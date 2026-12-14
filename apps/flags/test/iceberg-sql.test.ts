import { expect, it } from "vitest"
import { compileIceberg } from "../src/worker/icebergSql.ts"
import { sqlPlan } from "../src/worker/studioSql.ts"
const catalog = new Set(["events", "facts", "identities", "orders"])
const compile = (sql: string) => compileIceberg(sqlPlan(sql, {}), catalog)
it.each([
  "SELECT * FROM waymark.events",
  'SELECT * FROM "waymark"."datasets"',
  "SELECT * FROM unknown",
  "SELECT * FROM ws_current_ids",
  "WITH events AS (SELECT * FROM orders) SELECT * FROM events",
  "WITH x AS (DELETE FROM events RETURNING *) SELECT * FROM x",
  "WITH x AS (SELECT * FROM x) SELECT * FROM events",
  "SELECT * FROM events, waymark.identities",
  "SELECT e.event FROM events e JOIN (SELECT * FROM waymark.facts) f ON 1=1",
  "SELECT event FROM events WHERE user_id IN (SELECT user_id FROM waymark.events)",
  "SELECT (SELECT COUNT(*) FROM other) AS n FROM events",
  "SELECT * FROM events WHERE EXISTS (SELECT 1 FROM waymark.facts)",
  "SELECT * FROM events UNION ALL SELECT * FROM secret",
  "SELECT * FROM events WHERE event = 'x' OR 1=1; SELECT * FROM facts",
  "SELECT * FROM read_parquet('data')",
  "SELECT * FROM events JOIN generate_series(1,10) ids ON 1=1",
  "SELECT arbitrary_function('data') FROM events",
  "SELECT other.count(*) FROM events",
  "SELECT * INTO copy FROM events",
  "SELECT 1",
  "SELECT :table FROM events",
])("denies out-of-scope or unsupported SQL before Basin receives it · %s", (sql) => {
  expect(() => compile(sql)).toThrow()
})
it("emits only referenced tables, with simple identifiers and parameter binding outside the SQL text", () => {
  const query = compileIceberg(
    sqlPlan(
      `WITH people AS (
    SELECT DISTINCT user_id FROM events e WHERE event=:name AND json_get_str(properties_json, 'plan') = 'Plus'
  ) SELECT p.user_id, sum(o.amount) AS value FROM people p LEFT JOIN orders o USING (user_id)
    WHERE o.amount BETWEEN :minimum AND 100 AND p.user_id IS NOT NULL
    GROUP BY p.user_id ORDER BY value DESC LIMIT 20`,
      { name: "text", minimum: "number" },
    ),
    catalog,
  )
  expect([...query.tables]).toEqual(["events", "orders"])
  expect(query.args).toEqual(["name", { literal: "plan" }, { literal: "Plus" }, "minimum"])
  expect(query.text).toContain('FROM "events" AS "e"')
  expect(query.text).toContain('LEFT JOIN "orders" AS "o" USING ("user_id")')
  expect(query.text).not.toContain("Plus")
})
it("accepts common warehouse analysis expressions and nested, scoped queries", () => {
  const query = compile(`SELECT CASE WHEN is_identified THEN upper(event) ELSE 'Anon' END AS label,
    ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY occurred_at_ms) AS n,
    CAST(occurred_at_ms AS BIGINT) AS t FROM events e
    WHERE EXISTS (SELECT 1 FROM identities i WHERE i.person_id=e.user_id)
      AND event IN ('x','y') AND event NOT LIKE 'private%'
    UNION ALL SELECT kind, version, occurred_at_ms FROM facts`)
  expect([...query.tables]).toEqual(["events", "identities", "facts"])
  expect(query.text).toContain("UNION ALL")
  expect(query.args).toHaveLength(4)
})

it("preserves explicit UNION grouping and branch-local pagination without changing a flat chain", () => {
  const head = "SELECT event FROM events"
  const end = "SELECT kind FROM facts"
  const a = 'SELECT "event" FROM "events"'
  const b = 'SELECT "kind" FROM "facts"'
  expect(compile(`${head} UNION ALL (${head} UNION ${end})`).text).toBe(`${a} UNION ALL (${a} UNION ${b})`)
  expect(compile(`${head} UNION ALL ${head} UNION ${end} ORDER BY 1 LIMIT 1`).text).toBe(
    `${a} UNION ALL ${a} UNION ${b} ORDER BY 1 LIMIT 1`,
  )
  expect(compile(`${head} UNION ALL (${head} LIMIT 1) UNION (${end} LIMIT 1)`).text).toBe(
    `${a} UNION ALL (${a} LIMIT 1) UNION (${b} LIMIT 1)`,
  )
  expect(compile(`${head} UNION ALL (${end} ORDER BY 1 DESC LIMIT 1 OFFSET 2)`).text).toBe(
    `${a} UNION ALL (${b} ORDER BY 1 DESC LIMIT 1 OFFSET 2)`,
  )
  const query = compile(`SELECT * FROM ((${head} ORDER BY 1 LIMIT 1) UNION (${end} LIMIT 1)) AS shortlist`)
  expect(query.text).toBe(`SELECT * FROM ((${a} ORDER BY 1 LIMIT 1) UNION (${b} LIMIT 1)) AS "shortlist"`)
  expect(() => compile(`${head} UNION ALL (${end} UNION SELECT * FROM secret)`)).toThrow()
})

it("maps common SQL aliases onto Basin names without interpolating arguments", () => {
  const query = compile(`SELECT variance(mod(v, 2)), ceiling(sign(v)) FROM events`)
  expect(query.text).toBe('SELECT var_samp(("v" % 2)), ceil(signum("v")) FROM "events"')
  expect(() => compile("SELECT mod(v) FROM events")).toThrow()
})
