import * as Effect from "effect/Effect"
import type { BasinSql } from "./basinSql.js"
import { check, sqlPlan, StudioError } from "@waystone/core/studioSql"
import {
  basin,
  quote,
  relation,
  scope,
  validKey,
  type Head,
  type Page,
  type LakeConfig,
  type Reader,
  type SourceRequest,
} from "./lake.js"

const invalid = "Keyed models require a direct primary key and row-local SQL"

// Only a small subset of operator-owned SQL has a sound change set consisting
// of the changed input keys. Leave all other transformations on full refresh.
export function validateKeyedModel(source: Reader, config: LakeConfig) {
  if (!("incremental" in source) || source.incremental === undefined) return
  check(source.kind === "model" && source.incremental === "keyed", invalid)
  const { key, inputs } = source
  check(
    inputs.every((i) => config.datasets[i].kind !== "listener" && config.datasets[i].key === key),
    invalid,
  )

  // sqlPlan validates identifiers and turns quoted literals into placeholders.
  const sql = sqlPlan(source.sql, {}).text.toLowerCase().replace(/"/g, "").trim().replace(/\s+/g, " ")
  const parts = /^select (.+?) from (.+?)(?: where (.+))?$/.exec(sql)
  check(parts, invalid)
  const [, select, from, where = ""] = parts
  check(
    !/\b(select|from|where|limit|offset|fetch|over|group|order|having|union|except|intersect|cross|right|full|current_date|current_time|current_timestamp|localtime|localtimestamp)\b/.test(
      [select, from, where].join(" "),
    ),
    invalid,
  )
  // Allow deterministic scalar projections and predicates, never aggregate
  // functions reducing multiple input keys or a clock-dependent expression.
  const scalar =
    /^(abs|round|lower|upper|length|trim|substr|substring|concat|coalesce|nullif|cast|and|or|not|in|when|then|else)$/
  for (const m of (select + " " + where).matchAll(/\b(\w+)\s*\(/g)) check(scalar.test(m[1]), invalid)

  const aliases = new Set<string>()
  const unused = new Set(inputs)
  const tables = from.replace(/\s*([.=])\s*/g, "$1").split(/ (?:inner |left (?:outer )?)?join /)
  for (const [i, table] of tables.entries()) {
    const [ref, clause] = table.split(/ (?=on |using\b)/, 2)
    const match = /^(\w+)(?: (?:as )?(\w+))?$/.exec(ref)
    check(match && unused.delete(match[1]), invalid)
    const alias = match[2] ?? match[1]
    check(!aliases.has(alias), invalid)
    if (!i) {
      check(!clause, invalid)
      checkKeyProjection(select, alias, key)
    } else if (clause?.replaceAll(" ", "") !== `using(${key})`) {
      const equal = /^on (\w+)\.(\w+)=(\w+)\.(\w+)$/.exec(clause ?? "")
      check(
        equal &&
          equal[2] === key &&
          equal[4] === key &&
          ((equal[1] === alias && aliases.has(equal[3])) || (equal[3] === alias && aliases.has(equal[1]))),
        invalid,
      )
    }
    aliases.add(alias)
  }
  check(!unused.size, invalid)
}

// Require exactly one unmodified key from the left input, which is present
// even on a left join. Ignore commas nested inside scalar expressions.
function checkKeyProjection(select: string, alias: string, key: string) {
  const direct = new RegExp(`^(?:${alias}\\.)?(?:\\*|${key}(?: (?:as )?${key})?)$`)
  const projectsKey = new RegExp(`(?:^|[. ])(?:${key}|\\*)$`)
  let depth = 0
  let start = 0
  let found = false
  for (let j = 0; j <= select.length; j++) {
    if (select[j] === "(") depth++
    if (select[j] === ")") depth--
    if (!depth && (select[j] === "," || j === select.length)) {
      const field = select.slice(start, j).trim()
      if (projectsKey.test(field)) {
        check(!found && direct.test(field), invalid)
        found = true
      }
      start = j + 1
    }
  }
  check(found, invalid)
}

// A reset or compaction can remove the previous generation from the retained
// chain. Missing ancestry requires a new full output, including old deletions.
export function canIncrement(inputs: Record<string, Head>, prev: Record<string, string>) {
  const names = Object.keys(inputs)
  return (
    names.length > 0 &&
    names.length === Object.keys(prev).length &&
    names.every((name) => inputs[name].generations.includes(prev[name]))
  )
}

export const keyedPage = Effect.fn("Lake.keyedPage")(function* ({
  env,
  config,
  source,
  job,
}: SourceRequest): Effect.fn.Return<Page, StudioError, BasinSql> {
  const prev = job.previousInputs
  if (!(
    source.kind === "model" &&
    source.incremental === "keyed" &&
    job.since &&
    prev &&
    canIncrement(job.inputs, prev)
  ))
    return yield* Effect.fail(new StudioError(invalid))
  const changes: string[] = []
  for (const name of source.inputs) {
    const chain = job.inputs[name].generations
    const added = chain.slice(chain.indexOf(prev[name]) + 1)
    if (added.length) changes.push(`(${scope(env, name)} AND generation IN (${added.map(quote).join(",")}))`)
  }
  const delta = { delta: true, base: job.since, snapshot: job.generation }
  if (!changes.length) return { ...delta, rows: [] }

  // Include tombstones. A deleted item can remove a join result or reveal
  // another row, so always reevaluate all inputs at the pinned generations.
  const size = source.pageSize ?? 1000
  const cursor = job.cursor ? " AND row_key>" + quote(job.cursor) : ""
  const dirty = yield* basin(
    config,
    `SELECT DISTINCT row_key FROM waymark.datasets
    WHERE (${changes.join(" OR ")})${cursor} ORDER BY row_key LIMIT ${size + 1}`,
  )
  if (!dirty.length) return { ...delta, rows: [] }
  let previous = job.cursor
  const keys: string[] = []
  for (const { row_key } of dirty) {
    if (!validKey(row_key) || row_key.includes("\\") || (previous && previous >= row_key))
      return yield* Effect.fail(new StudioError("Changed keys must be unique and ordered"))
    previous = row_key
    if (keys.length < size) keys.push(row_key)
  }
  const inputs = source.inputs.map((name) =>
    relation(env, name, config.datasets[name], job.inputs[name], keys),
  )
  const rows = yield* basin(
    config,
    `WITH ${inputs.join(",")}
    SELECT * FROM (${source.sql}) AS model ORDER BY "${source.key}" LIMIT ${keys.length + 1}`,
  )
  const missing = new Set(keys)
  for (const row of rows) {
    const key = row[source.key]
    if (typeof key !== "string" || !missing.delete(key))
      return yield* Effect.fail(new StudioError("Expected at most one result per changed key"))
  }
  return { ...delta, rows, deleted: [...missing], next: dirty.length > size ? keys.at(-1) : null }
})
