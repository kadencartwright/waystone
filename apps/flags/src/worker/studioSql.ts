import { compileInsight, chartTypes } from "../core/insights.js"
import type { Chart, Columns, Params, QuerySpec, Row, Values } from "../core/studio.js"

export class StudioError extends Error {
  status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}
export function check(value: unknown, message: string, status?: number): asserts value {
  if (!value) throw new StudioError(message, status)
}
export const object = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v)
export function identifier(name: unknown): asserts name is string {
  check(
    typeof name === "string" &&
      /^[a-z][a-z0-9_]{0,47}$/.test(name) &&
      !/^(ws_|sqlite_|pragma_|constructor$|prototype$)/.test(name),
    "Use a lowercase identifier up to 48 characters, starting with a letter",
  )
}
export function revision(n: unknown): asserts n is number {
  check(Number.isSafeInteger(n) && Number(n) > 0, "Provide a positive integer version")
}
export function title(label: unknown): asserts label is string {
  check(
    typeof label === "string" && label.trim() && label.length <= 100,
    "Give this a title of 1–100 characters",
  )
}
export function format(kind: unknown) {
  check(
    kind === undefined ||
      (typeof kind === "string" && ["percent", "number", "usd", "duration"].includes(kind)),
    "Invalid value format",
  )
}
export function chart(kind: unknown): asserts kind is Chart {
  check(typeof kind === "string" && (chartTypes as readonly string[]).includes(kind), "Invalid chart type")
}
export function validateValues(params: Params, values: Values) {
  check(
    object(values) && Object.keys(values).length === Object.keys(params).length,
    "Supply exactly the declared parameters",
  )
  for (const [name, type] of Object.entries(params)) {
    const v = values[name]
    check(
      Object.hasOwn(values, name) &&
        (type === "text"
          ? typeof v === "string" && v.length <= 2048
          : type === "number"
            ? Number.isFinite(v)
            : typeof v === "boolean"),
      "Invalid or missing " + type + " parameter " + name,
    )
  }
}
export const byteLength = (s: string) => new TextEncoder().encode(s).length
export function snapshot(columns: Columns, rows: Row[]) {
  check(
    object(columns) && Object.keys(columns).length > 0 && Object.keys(columns).length <= 40,
    "Supply 1–40 typed columns",
  )
  const cols = Object.keys(columns)
  for (const col of cols) {
    identifier(col)
    check(["TEXT", "INTEGER", "REAL"].includes(columns[col]), "Invalid column type")
  }
  check(Array.isArray(rows) && rows.length <= 10000, "A snapshot can contain at most 10,000 rows")
  for (const row of rows) {
    check(object(row) && Object.keys(row).length === cols.length, "Row does not match the schema")
    for (const col of cols) {
      const value = row[col]
      check(
        Object.hasOwn(row, col) &&
          (value === null ||
            (columns[col] === "TEXT"
              ? typeof value === "string" && byteLength(value) <= 32768
              : columns[col] === "REAL"
                ? Number.isFinite(value)
                : Number.isSafeInteger(value))),
        "Invalid value in " + col,
      )
    }
  }
  return cols
}

// Run user text only as a subquery on a per-environment analytics database.
// The lexer preserves quoted literals and translates :names to bound values.
// It also records identifiers for binding immutable materialization revisions.
export function sqlPlan(sql: string, params: Params) {
  check(
    typeof sql === "string" &&
      sql.length <= 16384 &&
      /^\s*(select|with)\b/i.test(sql) &&
      !/[;\0]|--|\/\*|\*\//.test(sql),
    "Use one SELECT or WITH statement up to 16 KiB without comments or semicolons",
  )
  check(object(params) && Object.keys(params).length <= 16, "Define up to 16 parameters")
  const names = Object.keys(params)
  for (const key of names) {
    identifier(key)
    check(["text", "number", "boolean"].includes(params[key]), "Unknown parameter type")
  }
  let depth = 0
  const args: (string | { literal: string })[] = []
  const identifiers = new Set<string>()
  const text = sql.replace(
    /'(?:[^']|'')*'|"(?:[^"]|"")*"|:[a-zA-Z_][a-zA-Z0-9_]*|[a-zA-Z_][a-zA-Z0-9_]*|[\[\]\x60'"@?:$()]/g,
    (token) => {
      // SQLite also accepts a single-quoted string as a table name. Binding
      // literals keeps them out of identifier positions and dependency tracking.
      if (token.length > 1 && token[0] === "'") {
        args.push({ literal: token.slice(1, -1).replaceAll("''", "'") })
        return "?"
      }
      if (token === "(") depth++
      else if (token === ")") check(--depth >= 0, "Unbalanced SQL parentheses")
      else if (token[0] === ":") {
        const key = token.slice(1)
        check(names.includes(key), "Declare parameter " + key)
        args.push(key)
        return "?"
      } else {
        const id = (token[0] === '"' ? token.slice(1, -1) : token).toLowerCase()
        check(
          /^[a-z_][a-z0-9_]*$/.test(id) &&
            !/^(?:ws_|_cf_|sqlite_|pragma_|load_extension$|readfile$|writefile$)/.test(id),
          "Use simple identifiers, single-quoted literals and :named parameters. Internal tables are private.",
        )
        identifiers.add(id)
      }
      return token
    },
  )
  check(depth === 0, "Unbalanced SQL parentheses")
  check(
    args.filter((arg) => typeof arg === "string").length <= 64 && names.every((n) => args.includes(n)),
    "Use every declared parameter and at most 64 references",
  )
  return { text, args, identifiers }
}

export function definition(spec: QuerySpec) {
  check(object(spec), "Provide a query")
  check(
    spec.engine === undefined || spec.engine === "basin" || spec.engine === "iceberg",
    "Unknown query engine",
  )
  check(!spec.engine || typeof spec.sql === "string", "Iceberg requires a SQL query")
  check(spec.membershipReport === undefined || spec.engine === "basin", "Invalid membership report")
  identifier(spec.name)
  title(spec.title)
  chart(spec.chart)
  format(spec.format)
  check(
    Number.isInteger(spec.ttlSeconds) && spec.ttlSeconds >= 0 && spec.ttlSeconds <= 86400,
    "Use a cache lifetime of 0–86400 seconds",
  )
  check((spec.insight !== undefined) !== (spec.sql !== undefined), "Choose visual insight or SQL")
  let sql: string
  if (spec.insight !== undefined) {
    try {
      sql = compileInsight(spec.insight)
    } catch (e) {
      throw new StudioError(e instanceof Error ? e.message : "Invalid insight")
    }
  } else sql = spec.sql!
  return sqlPlan(sql, spec.params)
}
export type Plan = ReturnType<typeof sqlPlan>
export type Pins = Record<string, number>
export const physical = (name: string, version: number) => "ws_m_" + version + "_" + name
export function select(plan: Plan, pins: Pins, values: Values, limit: number) {
  const refs = Object.entries(pins).map(
    ([name, v]) => '"' + name + '" AS (SELECT * FROM "' + physical(name, v) + '")',
  )
  const sql =
    (refs.length ? "WITH " + refs.join(", ") + " " : "") + "SELECT * FROM (" + plan.text + ") LIMIT " + limit
  const bindings = plan.args.map((k) => {
    if (typeof k !== "string") return k.literal
    return typeof values[k] === "boolean" ? Number(values[k]) : values[k]
  })
  return { sql, bindings }
}
