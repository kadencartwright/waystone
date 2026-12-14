import { expect, it } from "vitest"
import { parameterNames, sqlTokens } from "../src/console/sql-tokens.ts"
import { sqlPlan } from "../src/worker/studioSql.ts"

it("uses the same placeholders as a prepared query and preserves first-use order", () => {
  const sql = `WITH c AS (SELECT ':literal''s :alias' AS "title", :plan2 AS plan)
    SELECT title FROM c WHERE plan = :plan2 OR length(title) >= :min_plays`
  const names = parameterNames(sql)
  expect(names).toEqual(["plan2", "min_plays"])
  const { args } = sqlPlan(sql, Object.fromEntries(names.map((k) => [k, "text"])))
  expect([...new Set(args.filter((arg) => typeof arg === "string"))]).toEqual(names)
})

it("classifies SQLite and Basin tokens case-insensitively without altering any text", () => {
  const sql = `sElect "event", Count (*) OVER (PARTITION BY user_id), 0xFf, .5e-2, 1.
FROM events WHERE event = '🎵<span> & ''more''' AND timestamp > :start_utc`
  const tokens = sqlTokens(sql)
  expect(tokens.map((t) => t.text).join("")).toBe(sql)
  expect(tokens.filter((t) => t.kind).map(({ kind, text }) => [kind, text])).toEqual([
    ["keyword", "sElect"],
    ["identifier", '"event"'],
    ["function", "Count"],
    ["keyword", "OVER"],
    ["keyword", "PARTITION"],
    ["keyword", "BY"],
    ["number", "0xFf"],
    ["number", ".5e-2"],
    ["number", "1."],
    ["keyword", "FROM"],
    ["keyword", "WHERE"],
    ["string", "'🎵<span> & ''more'''"],
    ["keyword", "AND"],
    ["parameter", ":start_utc"],
  ])
})

it("never turns quoted strings, comments or unfinished input into parameter fields", () => {
  for (const tail of [
    "'it''s :ignored",
    '"name""with :ignored"',
    "-- :ignored\n",
    "/* :ignored */",
    "/* :ignored",
    ":mixedCase, :_private",
  ]) {
    const sql = "SELECT :id, " + tail
    expect(parameterNames(sql)).toEqual(["id"])
    expect(
      sqlTokens(sql)
        .map((t) => t.text)
        .join(""),
    ).toBe(sql)
  }
})

it("round-trips empty, pasted and full-length text", () => {
  for (const sql of ["", "SELECT\t\n\r\n", "SELECT\n * -- 😀\n", "'".repeat(16384)]) {
    expect(
      sqlTokens(sql)
        .map((t) => t.text)
        .join(""),
    ).toBe(sql)
  }
})
