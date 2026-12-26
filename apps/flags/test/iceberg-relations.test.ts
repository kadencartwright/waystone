import { readFileSync } from "node:fs"
import { DatabaseSync } from "node:sqlite"
import { expect, it } from "vitest"
import { denialFields, eventFields, factFields, identityFields, linkFields } from "@waystone/protocol/contract"
import { table } from "@waystone/protocol/testing/lake"
import { datasetAliases, icebergTables, ingestionRelations } from "../src/worker/icebergRelations.ts"

const prefix = (...names: string[]) =>
  "WITH " + ingestionRelations("live-us", new Set(names)).join(", ") + " "

// Use the real sink contracts and compare against the independent ingestion
// readers. The standalone SQL examples cover all projects.
function expected(db: DatabaseSync, relation: "events" | "facts") {
  const sql = readFileSync(new URL(`../../../packages/alchemy-product/test/compat/sql/resolved_${relation}.sql`, import.meta.url), "utf8")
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
  table(db, "links", linkFields)
  table(db, "facts", factFields)
  table(db, "denials", denialFields)
  const all = prefix("events", "identities", "facts", "listeners")
  const reads = (sql: string) => {
    const tables = sql.match(/(?<=(FROM|JOIN) waymark\.)\w+/g)
    expect(sql.match(/FROM waymark\.\w+( \w)?\s+WHERE (\w\.)?project_id = 'live-us'/g)).toHaveLength(
      tables!.length,
    )
    return [...new Set(tables)].sort()
  }
  expect(reads(all)).toEqual(["denials", "events", "facts", "identities", "links"])
  const settled = ingestionRelations("live-us", new Set(["events"]), {
    settled: 5,
    window: { where: "occurred_at_ms > 3", since: ["3"] },
  })
  expect(reads(settled.join(", "))).toEqual(["denials", "events", "identities", "links", "repeats"])
  // A count-only report with no denials skips links, identities and denials altogether.
  const pruned = ingestionRelations("live-us", new Set(["events"]), {
    settled: 5,
    people: false,
    links: false,
    denials: { erased: [], consent: [] },
  })
  expect(reads(pruned.join(", "))).toEqual(["events", "repeats"])
  expect(() => ingestionRelations("live-us", new Set(["events"]), { settled: NaN })).toThrow()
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

const visit = {
  project_id: "live-us",
  source: "server",
  subject: "sub",
  uuid: "a",
  event: "Visit",
  distinct_id: "device",
  is_identified: false,
  session_id: "s",
  device_id: "d",
  occurred_at_ms: 100,
  received_at_ms: 102,
  properties_json: '{"path":"home"}',
}
const mapping = {
  project_id: "live-us",
  fact_id: "server:link",
  distinct_id: "device",
  person_id: "account",
  is_identified: true,
  occurred_at_ms: 200,
  received_at_ms: 202,
  version: 5,
  kind: "link",
  properties_json: "{}",
  traits_json: "[]",
  status: "",
}
function tables(db: DatabaseSync) {
  db.exec("ATTACH ':memory:' AS waymark")
  const identityRow = table(db, "identities", identityFields)
  const linkRow = table(db, "links", linkFields)
  return {
    event: table(db, "events", eventFields),
    identity(row: Record<string, string | number | boolean>) {
      identityRow(row)
      if (row.kind === "link")
        linkRow({
          project_id: row.project_id,
          distinct_id: row.distinct_id,
          person_id: row.person_id,
          is_identified: row.is_identified,
          version: row.version,
        })
    },
    denial: table(db, "denials", denialFields),
  }
}

it("keeps the first event per source and resolves every event through the newest mapping", () => {
  using db = new DatabaseSync(":memory:")
  const { event, identity } = tables(db)
  event(visit)
  event(visit)
  event({ ...visit, event: "Edited", occurred_at_ms: 150, received_at_ms: 112 })
  event({ ...visit, source: "browser", received_at_ms: 900 })
  event({ ...visit, project_id: "other", event: "Foreign", received_at_ms: 1 })
  event({ ...visit, uuid: "b", distinct_id: "anonymous" })
  identity({ ...mapping, kind: "profile", person_id: "device", is_identified: false, version: 1 })
  identity(mapping)
  identity(mapping)
  identity({ ...mapping, project_id: "other", person_id: "foreign", version: 99 })
  identity({ ...mapping, kind: "profile", distinct_id: "account", properties_json: '{"plan":"free"}' })
  identity({
    ...mapping,
    kind: "profile",
    distinct_id: "account",
    properties_json: '{"plan":"pro"}',
    version: 10,
  })
  // The fold's own record of a rejected claim is not a mapping.
  identity({ ...mapping, kind: "decision", person_id: "thief", version: 50, status: "conflict" })
  const all = db.prepare(prefix("events") + "SELECT * FROM events").all()
  expect(all).toHaveLength(3)
  expect(all.map(({ user_id, timestamp, properties, ...r }) => r)).toEqual(
    expect.arrayContaining(expected(db, "events")),
  )
  expect(all.find((r) => r.source === "server" && r.uuid === "a")).toMatchObject({
    event: "Visit",
    user_id: "account",
    timestamp: 100,
    properties: visit.properties_json,
    is_identified: 1,
    person_properties_json: '{"plan":"pro"}',
    profile_version: 10,
  })
  expect(all.find((r) => r.source === "browser")?.user_id).toBe("account")
  // Not folded yet, so it is its own person.
  expect(all.find((r) => r.uuid === "b")).toMatchObject({
    user_id: "anonymous",
    person_properties_json: null,
  })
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

it("hides what arrived during an opt-out and everything about an erased person", () => {
  using db = new DatabaseSync(":memory:")
  const { event, identity, denial } = tables(db)
  const decide = {
    project_id: "live-us",
    distinct_id: "account",
    reason: "consent",
    denied: true,
    revision: 1,
  }
  // Out at 200, back in at 300, out again at 400. The second row was sent twice.
  denial({ ...decide, at_ms: 200 })
  denial({ ...decide, denied: false, revision: 2, at_ms: 300 })
  denial({ ...decide, denied: false, revision: 2, at_ms: 300 })
  denial({ ...decide, revision: 3, at_ms: 400 })
  denial({ ...decide, project_id: "other", distinct_id: "gone", reason: "erasure", at_ms: 1 })
  identity(mapping)
  for (const at of [100, 250, 350, 450]) {
    event({ ...visit, source: "public", uuid: "own-" + at, distinct_id: "account", received_at_ms: at })
    // The opt-out names the account. Its device is hidden by the mapping.
    event({ ...visit, source: "public", uuid: "device-" + at, received_at_ms: at })
    event({ ...visit, uuid: "accepted-" + at, distinct_id: "account", received_at_ms: at })
    event({ ...visit, source: "public", uuid: "gone-" + at, distinct_id: "gone", received_at_ms: at })
  }
  const seen = () => {
    const rows = db.prepare(prefix("events") + "SELECT * FROM events ORDER BY uuid").all()
    expect(rows.map(({ user_id, timestamp, properties, ...r }) => r)).toEqual(
      expected(db, "events").sort((a, b) => (String(a.uuid) < String(b.uuid) ? -1 : 1)),
    )
    return rows.map((r) => r.uuid)
  }
  const always = ["accepted-100", "accepted-250", "accepted-350", "accepted-450"]
  const others = ["gone-100", "gone-250", "gone-350", "gone-450"]
  expect(seen()).toEqual([...always, "device-100", "device-350", ...others, "own-100", "own-350"])
  // Inline denials and links:false pruning must match the full query exactly.
  const inlineConsent = {
    erased: [] as string[],
    consent: [
      { id: "account", at: 200, until: 300 },
      { id: "account", at: 400, until: null },
    ],
  }
  for (const reading of [
    { people: false, links: false },
    { people: false, links: true, denials: inlineConsent },
    { people: false, links: false, denials: inlineConsent },
  ]) {
    const sql =
      "WITH " +
      ingestionRelations("live-us", new Set(["events"]), reading).join(", ") +
      " SELECT uuid FROM events ORDER BY uuid"
    expect(db.prepare(sql).all().map((r) => r.uuid)).toEqual([
      ...always,
      "device-100",
      "device-350",
      ...others,
      "own-100",
      "own-350",
    ])
  }
  denial({ ...decide, reason: "erasure", revision: 4, at_ms: 500 })
  expect(seen()).toEqual(others)
  const inlineBoth = { erased: ["account"], consent: inlineConsent.consent }
  for (const reading of [
    { people: false, links: false },
    { people: false, links: true, denials: inlineBoth },
    { people: false, links: false, denials: inlineBoth },
  ]) {
    const sql =
      "WITH " +
      ingestionRelations("live-us", new Set(["events"]), reading).join(", ") +
      " SELECT uuid FROM events ORDER BY uuid"
    expect(db.prepare(sql).all().map((r) => r.uuid)).toEqual(others)
  }
  expect(db.prepare(prefix("identities") + "SELECT * FROM identities").all()).toEqual([])
  expect(
    db
      .prepare(
        "WITH " +
          ingestionRelations("live-us", new Set(["identities"]), { denials: inlineBoth }).join(", ") +
          " SELECT * FROM identities",
      )
      .all(),
  ).toEqual([])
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
