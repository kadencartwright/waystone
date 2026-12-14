import { readFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import { eventFields, factFields, identityFields } from "@waystone/protocol/contract"
import { table } from "@waystone/protocol/testing/lake"
import { datasetAliases, icebergTables, ingestionRelations } from "../src/worker/icebergRelations.ts"

const prefix = (...names: string[]) =>
  "WITH " + ingestionRelations("live-us", new Set(names)).join(", ") + " "

// Use the real sink contracts and compare against the independent ingestion
// readers. The standalone SQL examples cover all projects.
function expected(db: DatabaseSync, relation: "events" | "facts") {
  const sql = readFileSync(new URL(`../../ingest/sql/resolved_${relation}.sql`, import.meta.url), "utf8")
  return db
    .prepare(sql)
    .all()
    .filter((r) => r.project_id === "live-us")
}

it("exposes only logical schemas and keeps every dataset reachable through namespace collisions", () => {
  const datasets = {
    dataset_dataset_events: { columns: { total: "REAL" } },
    dataset_events: { columns: { content_id: "TEXT" } },
    events: { columns: { id: "INTEGER" }, token: "private" },
    facts: { columns: { amount: "REAL" } },
    dataset_dataset_facts: { columns: { day: "TEXT" } },
    listeners: { columns: { key: "TEXT" } },
  } as const
  const aliases = new Map([
    ["dataset_events", "events"],
    ["dataset_dataset_events", "dataset_events"],
    ["dataset_dataset_dataset_events", "dataset_dataset_events"],
    ["dataset_facts", "facts"],
    ["dataset_dataset_facts", "dataset_dataset_facts"],
    ["listeners", "listeners"],
  ])
  expect(datasetAliases(datasets)).toEqual(aliases)
  expect(datasetAliases(Object.fromEntries(Object.entries(datasets).reverse()))).toEqual(aliases)
  const tables = icebergTables(datasets)
  expect(tables.filter((t) => t.kind === "dataset")).toHaveLength(aliases.size)
  for (const [name, key] of aliases) {
    expect(tables.find((t) => t.name === name)).toEqual({
      kind: "dataset",
      ...(name !== key ? { dataset: key } : {}),
      name,
      columns: datasets[key as keyof typeof datasets].columns,
    })
  }
  expect(JSON.stringify(tables)).not.toContain("private")
})

it("scopes all physical inputs before ranking, omits unused sources and matches the advertised columns", () => {
  using db = new DatabaseSync(":memory:")
  db.exec("ATTACH ':memory:' AS waymark")
  table(db, "events", eventFields)
  table(db, "identities", identityFields)
  table(db, "facts", factFields)
  const all = prefix("events", "identities", "facts", "listeners")
  expect(all.match(/WHERE project_id = 'live-us'/g)).toHaveLength(3)
  expect(all).not.toContain("waymark.datasets")
  expect(prefix("facts")).not.toContain("waymark.events")
  expect(prefix("identities")).not.toContain("waymark.events")
  expect(prefix("events")).not.toContain("waymark.facts")
  expect(ingestionRelations("live-us", new Set(["listeners", "other"]))).toEqual([])
  expect(() => ingestionRelations("invalid 'project'", new Set(["events"]))).toThrow()
  const tables = icebergTables({})
  expect(tables.map((t) => t.name)).toEqual(["events", "identities", "facts"])
  for (const { name, columns, kind } of tables) {
    expect(kind).toBe(name)
    const fields = db
      .prepare(all + "SELECT * FROM " + name)
      .columns()
      .map((col) => col.name)
    expect(fields).toEqual(Object.keys(columns))
  }
  expect(tables[0].columns).toMatchObject({ event: "TEXT", is_identified: "INTEGER", timestamp: "INTEGER" })
  expect(tables[2].columns.value).toBe("REAL")
})

it("keeps the first event per source and resolves later identities without regressing newer events", () => {
  using db = new DatabaseSync(":memory:")
  db.exec("ATTACH ':memory:' AS waymark")
  const event = table(db, "events", eventFields)
  const identity = table(db, "identities", identityFields)
  const visit = {
    project_id: "live-us",
    source: "server",
    subject: "sub",
    uuid: "a",
    event: "Visit",
    distinct_id: "device",
    person_id: "device",
    is_identified: false,
    session_id: "s",
    device_id: "d",
    occurred_at_ms: 100,
    received_at_ms: 102,
    ingest_version: 2,
    properties_json: '{"path":"home"}',
    identity_status: "none",
  }
  event(visit)
  event(visit)
  event({ ...visit, event: "Edited", occurred_at_ms: 150, ingest_version: 12 })
  event({ ...visit, source: "browser", person_id: "newer", ingest_version: 8 })
  event({ ...visit, project_id: "other", event: "Foreign", ingest_version: 1 })
  event({ ...visit, uuid: "b", distinct_id: "anonymous", person_id: "anonymous" })
  const first = {
    project_id: "live-us",
    source_uuid: "link",
    distinct_id: "device",
    person_id: "device",
    is_identified: false,
    occurred_at_ms: 200,
    received_at_ms: 202,
    ingest_version: 1,
    kind: "profile",
    properties_json: "{}",
  }
  identity(first)
  const link = { ...first, kind: "link", ingest_version: 5, person_id: "account", is_identified: true }
  identity(link)
  identity(link)
  identity({ ...link, project_id: "other", person_id: "foreign", ingest_version: 99 })
  identity({ ...link, kind: "profile", distinct_id: "account", properties_json: '{"plan":"free"}' })
  identity({
    ...link,
    kind: "profile",
    distinct_id: "account",
    properties_json: '{"plan":"pro"}',
    ingest_version: 10,
  })
  const all = db.prepare(prefix("events") + "SELECT * FROM events").all()
  expect(all).toHaveLength(3)
  expect(all.map(({ user_id, timestamp, properties, ...r }) => r)).toEqual(
    expect.arrayContaining(expected(db, "events")),
  )
  expect(all.find((r) => r.source === "server" && r.uuid === "a")).toMatchObject({
    user_id: "account",
    timestamp: 100,
    properties: visit.properties_json,
    person_id_at_ingest: "device",
    is_identified_at_ingest: 0,
    is_identified: 1,
    person_properties_json: '{"plan":"pro"}',
    profile_version: 10,
  })
  expect(all.find((r) => r.source === "browser")?.user_id).toBe("newer")
  expect(all.find((r) => r.uuid === "b")?.person_properties_json).toBeNull()
  expect(db.prepare(prefix("events") + "SELECT * FROM events WHERE occurred_at_ms>=150").all()).toEqual([])
  const joined = db
    .prepare(
      prefix("events", "identities") +
        `
    SELECT i.kind, i.person_id, e.user_id FROM events e JOIN identities i ON e.distinct_id = i.distinct_id
    WHERE e.source = 'server'`,
    )
    .all()
  expect(joined).toEqual([{ kind: "link", person_id: "account", user_id: "account" }])
})

it("collapses identical facts and rejects conflicting payloads even outside the requested time range", () => {
  using db = new DatabaseSync(":memory:")
  db.exec("ATTACH ':memory:' AS waymark")
  const fact = table(db, "facts", factFields)
  const outcome = {
    project_id: "live-us",
    fact_id: "f1",
    kind: "outcome",
    subject: "s",
    unit: "u",
    flag: "flag",
    variant: "a",
    experiment: "experiment",
    metric: "metric",
    event_uuid: "a",
    source: "server",
    design: "design",
    detail: "{}",
    version: 1,
    occurred_at_ms: 100,
    value: 1.25,
  }
  fact(outcome)
  fact(outcome)
  fact({ ...outcome, project_id: "other", value: 3 })
  fact({ ...outcome, fact_id: "f2" })
  fact({ ...outcome, fact_id: "f2", occurred_at_ms: 300 })
  fact({ ...outcome, fact_id: "f3" })
  fact({ ...outcome, fact_id: "f3", detail: '{"activation":true}' })
  const rows = db.prepare(prefix("facts") + "SELECT * FROM facts WHERE occurred_at_ms < 200").all()
  expect(rows).toEqual([outcome])
  expect(rows).toEqual(expected(db, "facts"))
})
