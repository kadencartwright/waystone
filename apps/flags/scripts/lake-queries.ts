import { readFile, readdir } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { Effect } from "effect"
import { BasinSql } from "../src/worker/basinSql.ts"
import { ingestionRelations } from "../src/worker/icebergRelations.ts"
import { pullSourceEffect } from "../src/worker/sources.ts"

const tables = ["events", "identities", "facts"]
const directory = fileURLToPath(
  new URL("../../../packages/alchemy-product/test/compat/sql/", import.meta.url),
)

// Every statement reports send to Iceberg for one project, by name. The fold's
// own queries depend on its progress, so callers record those as it runs. The
// cutoff says which rows to read with the help of the list of repeated events.
export async function lakeQueries(project: string, settled: number) {
  const queries = new Map<string, string>()
  for (const name of tables)
    queries.set(
      "relation " + name,
      `WITH ${ingestionRelations(project, new Set(tables)).join(",")} SELECT * FROM ${name}`,
    )
  const since = String(Date.now() - 86_400_000)
  const window = { where: `"occurred_at_ms" >= ${since}`, since: [since] }
  queries.set(
    "relation events in a window",
    `WITH ${ingestionRelations(project, new Set(["events"]), { window }).join(",")} SELECT * FROM events`,
  )
  for (const [name, reading] of Object.entries({
    "events with a list": { settled },
    "events in a window with a list": { settled, window, people: false },
    "events without links": { settled, people: false, links: false },
    "events without links and inline denials": {
      settled,
      people: false,
      links: false,
      denials: {
        erased: ["o'neil"],
        consent: [{ id: "ben", at: 0, until: null }],
      },
    },
    "events with links and inline denials": {
      settled,
      people: false,
      links: true,
      denials: {
        erased: ["o'neil"],
        consent: [{ id: "ben", at: 0, until: null }],
      },
    },
    "events with no denials": {
      settled,
      people: false,
      links: false,
      denials: { erased: [], consent: [] },
    },
  }))
    queries.set(
      "relation " + name,
      `WITH ${ingestionRelations(project, new Set(["events"]), reading).join(",")} SELECT * FROM events`,
    )
  queries.set(
    "denials probe",
    `SELECT distinct_id, reason, at_ms, until_ms FROM (SELECT distinct_id, reason, denied, at_ms, LEAD(at_ms) OVER (PARTITION BY distinct_id, reason ORDER BY revision) AS until_ms FROM (SELECT DISTINCT distinct_id, reason, denied, revision, at_ms FROM waymark.denials WHERE project_id='${project}') dedup) d WHERE denied LIMIT 65`,
  )
  const connection = { warehouse: "0".repeat(32) + "_lake", token: "unused" }
  for (const name of tables) {
    const kind = "lake-" + name
    await Effect.runPromise(
      pullSourceEffect(JSON.stringify({ [project]: { t: { kind, ...connection } } }), project, "t").pipe(
        Effect.provideService(BasinSql, {
          query: (_, sql) => {
            queries.set("source " + kind, sql)
            return Effect.succeed([])
          },
        }),
      ),
    )
  }
  for (const file of (await readdir(directory)).filter((file) => file.endsWith(".sql"))) {
    const sql = await readFile(directory + file, "utf8")
    queries.set(file, sql.replace(/^(\s*--.*\n)+/, "").replace(/;\s*$/, ""))
  }
  return queries
}

// SQLite has no booleans, and only some queries promise an order.
export const plain = (rows: Record<string, unknown>[]) =>
  rows
    .map((row) =>
      JSON.stringify(
        Object.entries(row)
          // Two lakes receive a row at different times.
          .filter(([key]) => key !== "__ingest_ts")
          .map(([key, value]) => [key, typeof value === "boolean" ? Number(value) : value])
          .sort(),
      ),
    )
    .sort()
