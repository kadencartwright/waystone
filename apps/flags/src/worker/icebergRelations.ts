import { eventFields, factFields, identityFields } from "@waystone/protocol/contract"
import type { Columns } from "@waystone/core/studio"

const types = { string: "TEXT", int64: "INTEGER", bool: "INTEGER", float64: "REAL" } as const
const columns = (fields: Record<string, keyof typeof types>): Columns =>
  Object.fromEntries(Object.entries(fields).map(([key, type]) => [key, types[type]]))

const ingestion = {
  events: {
    ...columns(eventFields),
    person_id_at_ingest: "TEXT",
    is_identified_at_ingest: "INTEGER",
    person_properties_json: "TEXT",
    profile_version: "INTEGER",
    user_id: "TEXT",
    timestamp: "INTEGER",
    properties: "TEXT",
  },
  identities: columns(identityFields),
  facts: columns(factFields),
} satisfies Record<string, Columns>
type Table = { name: string; dataset?: string; columns: Columns; kind: keyof typeof ingestion | "dataset" }

export function datasetAliases(datasets: Record<string, unknown>): Map<string, string> {
  // Move each occupied name in a collision chain one prefix to the right.
  // The mapping must not depend on the order of keys in the registry.
  const shifted = new Set<string>()
  for (let name of Object.keys(ingestion)) {
    while (Object.hasOwn(datasets, name)) {
      shifted.add(name)
      name = "dataset_" + name
    }
  }
  return new Map(Object.keys(datasets).map((name) => [shifted.has(name) ? "dataset_" + name : name, name]))
}

export function icebergTables(datasets: Record<string, { columns: Columns }>): Table[] {
  const builtins = Object.keys(ingestion) as (keyof typeof ingestion)[]
  const tables: Table[] = builtins.map((name) => ({ name, columns: ingestion[name], kind: name }))
  for (const [name, key] of datasetAliases(datasets))
    tables.push({
      name,
      ...(name !== key ? { dataset: key } : {}),
      columns: datasets[key].columns,
      kind: "dataset",
    })
  return tables
}

// These implement the ingestion readers in apps/ingest/sql. Scope every
// physical read before ranking. Report filters apply only to resolved rows.
export function ingestionRelations(env: string, names: ReadonlySet<string>): string[] {
  if (typeof env !== "string" || !/^[a-z][a-z0-9-]{0,47}$/.test(env)) throw Error("Invalid Iceberg project")
  const scope = `project_id = '${env}'`
  const ctes: string[] = []
  const ids = names.has("identities") ? '"identities"' : "ws_current_ids"
  if (names.has("events") || names.has("identities")) {
    // Rank profiles and links together. A former profile can become a link.
    ctes.push(
      `ws_ranked_ids AS (
        SELECT i.*, ROW_NUMBER() OVER (
          PARTITION BY project_id, distinct_id ORDER BY ingest_version DESC
        ) AS identity_rank FROM waymark.identities i WHERE ${scope}
      )`,
      `${ids} AS (
        SELECT ${Object.keys(identityFields).join(", ")} FROM ws_ranked_ids WHERE identity_rank = 1
      )`,
    )
  }
  if (names.has("events")) {
    // A new event may arrive before its corresponding identity commit. Only a
    // newer mapping can replace the person known at the time of ingestion.
    ctes.push(
      `ws_ranked_events AS (
        SELECT e.*, ROW_NUMBER() OVER (
          PARTITION BY project_id, source, uuid ORDER BY ingest_version
        ) AS event_rank FROM waymark.events e WHERE ${scope}
      )`,
      `ws_resolved_events AS (
        SELECT e.*, CASE WHEN m.ingest_version > e.ingest_version THEN m.person_id
                         ELSE e.person_id END AS current_person_id,
               m.is_identified AS member_identified
        FROM ws_ranked_events e LEFT JOIN ${ids} m
          ON m.project_id = e.project_id AND m.distinct_id = e.distinct_id
        WHERE e.event_rank = 1
      )`,
      `"events" AS (
        SELECT e.project_id, e.source, e.subject, e.uuid, e.event, e.distinct_id,
               e.current_person_id AS person_id,
               CASE WHEN e.is_identified OR e.member_identified OR p.is_identified
                    THEN TRUE ELSE FALSE END AS is_identified,
               e.session_id, e.device_id, e.occurred_at_ms, e.received_at_ms,
               e.ingest_version, e.properties_json, e.identity_status,
               e.person_id AS person_id_at_ingest, e.is_identified AS is_identified_at_ingest,
               p.properties_json AS person_properties_json, p.ingest_version AS profile_version,
               e.current_person_id AS user_id, e.occurred_at_ms AS "timestamp", e.properties_json AS properties
        FROM ws_resolved_events e LEFT JOIN ${ids} p
          ON p.project_id = e.project_id AND p.distinct_id = e.current_person_id AND p.kind = 'profile'
      )`,
    )
  }
  if (names.has("facts")) {
    // Delivery retries are identical. Different payloads sharing a fact ID
    // invalidate every copy, even when the conflict lies outside a report range.
    ctes.push(
      `ws_payloads AS (SELECT DISTINCT * FROM waymark.facts WHERE ${scope})`,
      `ws_checked_facts AS (
        SELECT f.*, COUNT(*) OVER (PARTITION BY project_id, fact_id) AS payload_count FROM ws_payloads f
      )`,
      `"facts" AS (
        SELECT ${Object.keys(factFields).join(", ")} FROM ws_checked_facts WHERE payload_count = 1
      )`,
    )
  }
  return ctes
}
