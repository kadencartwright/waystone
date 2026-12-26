import * as Effect from "effect/Effect"
import type { BasinSql } from "./basinSql.js"
import { StudioError } from "@waystone/core/studioSql"
import { basin, quote, relation, scope, validKey, type Page, type SourceRequest } from "./lake.js"

import { invalid, canIncrement } from "@waystone/alchemy-product/internal/keyed"
export { canIncrement, validateKeyedModel } from "@waystone/alchemy-product/internal/keyed"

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
