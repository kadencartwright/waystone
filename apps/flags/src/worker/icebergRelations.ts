import { eventFields, factFields, identityFields } from "@waystone/protocol/contract"
import type { Columns } from "@waystone/core/studio"

const types = { string: "TEXT", int64: "INTEGER", bool: "INTEGER", float64: "REAL" } as const
const columns = (fields: Record<string, keyof typeof types>): Columns =>
  Object.fromEntries(Object.entries(fields).map(([key, type]) => [key, types[type]]))

// The clocks inside traits_json and the fold's own bookkeeping stay private.
const { traits_json: _clocks, status: _status, ...identityRelation } = identityFields
const identityColumns = Object.keys(identityRelation)
const rawEvent = Object.keys(eventFields).join(", ")

const ingestion = {
  events: {
    ...columns(eventFields),
    person_id: "TEXT",
    person_properties_json: "TEXT",
    profile_version: "INTEGER",
    user_id: "TEXT",
    timestamp: "INTEGER",
    properties: "TEXT",
  },
  identities: columns(identityRelation),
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

// Everything a fact says. Two rows that differ here are a conflict.
export const factColumns = Object.keys(factFields).join(", ")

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
export interface Reading {
  // A report that only wants some days says so. Its conditions may use
  // nothing but `occurred_at_ms`.
  window?: { where: string; since?: string[] }
  // Whether a report asks what is known about a person: `personColumns`.
  people?: boolean
  // Ingestion has listed every repeated event up to this time, in milliseconds.
  // Without it every event is compared with every other.
  settled?: number
}
export type EventWindow = NonNullable<Reading["window"]>
// How much later than the first delivery a retry can arrive. It also covers
// clocks that run ahead, which capture accepts by up to 23 hours.
const RETRY_MS = 7 * 86_400_000
const personColumns = ["is_identified", "person_properties_json", "profile_version"] as const
export const asksAboutPeople = (column: string) => (personColumns as readonly string[]).includes(column)

export function ingestionRelations(
  env: string,
  names: ReadonlySet<string>,
  { window, people = true, settled }: Reading = {},
): string[] {
  if (typeof env !== "string" || !/^[a-z][a-z0-9-]{0,47}$/.test(env)) throw Error("Invalid Iceberg project")
  if (settled !== undefined && !Number.isSafeInteger(settled)) throw Error("Invalid Iceberg cutoff")
  const scope = `project_id = '${env}'`
  const ctes: string[] = []
  const newest = (name: string, kinds: string) =>
    `${name} AS (
        SELECT * FROM (
          SELECT i.*, ROW_NUMBER() OVER (
            PARTITION BY project_id, distinct_id ORDER BY version DESC
          ) AS identity_rank FROM waymark.identities i WHERE ${scope} AND ${kinds}
        ) ranked WHERE identity_rank = 1
      )`
  if (names.has("events") || names.has("identities"))
    ctes.push(
      // Each opt-out lasts until the next decision about the same ID. Erasure
      // has no start: it covers everything ever received.
      `ws_decisions AS (
        SELECT distinct_id, reason, denied, at_ms,
               LEAD(at_ms) OVER (PARTITION BY distinct_id, reason ORDER BY revision) AS until_ms
        FROM waymark.denials WHERE ${scope}
      )`,
      `ws_erased AS (SELECT DISTINCT distinct_id FROM ws_decisions WHERE reason = 'erasure' AND denied)`,
    )
  if (names.has("identities"))
    // Events are resolved through the unfiltered mapping. Without its link an
    // erased account's device would look like a person nobody has erased.
    ctes.push(
      // Rank profiles and links together. A former profile can become a link.
      newest("ws_current_ids", "kind <> 'decision'"),
      `"identities" AS (
        SELECT ${identityColumns.map((name) => "i." + name).join(", ")} FROM ws_current_ids i
        WHERE NOT EXISTS (SELECT 1 FROM ws_erased x WHERE x.distinct_id = i.distinct_id)
          AND NOT EXISTS (SELECT 1 FROM ws_erased x WHERE x.distinct_id = i.person_id)
      )`,
    )
  if (names.has("events")) {
    // The hourly fold has not seen the newest IDs. Until it does, an ID is its
    // own person. Opt-out is enforced at capture from a list up to a minute
    // old, and by ID alone. This hides what slipped past, linked devices included.
    const measured = (id: string) => `NOT EXISTS (SELECT 1 FROM ws_erased x WHERE x.distinct_id = ${id})
          AND NOT EXISTS (SELECT 1 FROM ws_decisions d
            WHERE d.distinct_id = ${id} AND d.reason = 'consent' AND d.denied
              AND e.source NOT IN ('server', 'browser')
              AND e.received_at_ms >= d.at_ms AND (d.until_ms IS NULL OR e.received_at_ms < d.until_ms))`
    // The first delivery decides when an event happened. If that was outside
    // the window, a later copy inside it must not stand in for it.
    const ranked = (among: string) => `SELECT e.*, ROW_NUMBER() OVER (
            PARTITION BY project_id, source, uuid ORDER BY received_at_ms, occurred_at_ms
          ) AS event_rank FROM waymark.events e WHERE ${among}`
    const recent = (row: string) =>
      window?.since
        ? ` AND (${window.since.map((since) => `${row}.received_at_ms >= CAST((${since}) AS BIGINT) - ${RETRY_MS}`).join(" OR ")})`
        : ""
    const chosen = window ? ` AND (${window.where})` : ""
    const events = () => {
      if (settled === undefined)
        return `SELECT ${rawEvent} FROM (
          ${ranked(scope + chosen)}${
            window
              ? ` AND NOT EXISTS (
            SELECT 1 FROM waymark.events h WHERE h.${scope}${recent("h")}
              AND h.source = e.source AND h.uuid = e.uuid
              AND (h.received_at_ms < e.received_at_ms
                OR (h.received_at_ms = e.received_at_ms AND h.occurred_at_ms < e.occurred_at_ms)))`
              : ""
          }
        ) r WHERE event_rank = 1`
      // Almost every event arrives once, and only those listed as repeated are
      // compared with their copies. Those too new to have been checked lose to
      // any copy that was. Each part joins a small table to a large one, and
      // says so plainly: an engine that guesses wrong runs out of memory.
      const listed = `EXISTS (SELECT 1 FROM waymark.repeats l
            WHERE l.${scope} AND l.kind = 'event' AND l.source = e.source AND l.uuid = e.uuid)`
      const cutoff = `to_timestamp_millis(${settled})`
      return `SELECT ${rawEvent} FROM waymark.events e
        WHERE ${scope}${chosen} AND __ingest_ts <= ${cutoff} AND NOT ${listed}
        UNION ALL
        SELECT ${rawEvent} FROM (
          ${ranked(`${scope}${recent("e")} AND ${listed}`)}
        ) r WHERE event_rank = 1${chosen}
        UNION ALL
        SELECT ${rawEvent} FROM (
          ${ranked(`${scope} AND __ingest_ts > ${cutoff} AND NOT ${listed}`)}
        ) r WHERE event_rank = 1${chosen} AND NOT EXISTS (
          SELECT 1 FROM waymark.events h WHERE h.${scope} AND h.__ingest_ts <= ${cutoff}
            AND h.__ingest_ts > to_timestamp_millis(${settled - RETRY_MS}) AND h.source = r.source AND h.uuid = r.uuid)`
    }
    const links = newest("ws_links", "kind = 'link'")
    const profiles = newest("ws_profiles", "kind = 'profile'")
    ctes.push(
      `ws_events AS (
        ${events()}
      )`,
      // An ID that was linked to a person stays linked to someone. Any other
      // ID is its own person, with or without a profile.
      links,
      ...(people ? [profiles] : []),
      `ws_resolved_events AS (
        SELECT e.*, COALESCE(m.person_id, e.distinct_id) AS person_id,
               m.is_identified AS member_identified
        FROM ws_events e LEFT JOIN ws_links m ON m.distinct_id = e.distinct_id
      )`,
      `"events" AS (
        SELECT e.project_id, e.source, e.subject, e.uuid, e.event, e.distinct_id,${
          people
            ? `
               CASE WHEN e.is_identified OR e.member_identified OR p.is_identified
                    THEN TRUE ELSE FALSE END AS is_identified,`
            : ""
        }
               e.session_id, e.device_id, e.occurred_at_ms, e.received_at_ms, e.properties_json,
               e.person_id,${people ? " p.properties_json AS person_properties_json, p.version AS profile_version," : ""}
               e.person_id AS user_id, e.occurred_at_ms AS "timestamp", e.properties_json AS properties
        FROM ws_resolved_events e${people ? " LEFT JOIN ws_profiles p ON p.distinct_id = e.person_id" : ""}
        WHERE ${measured("e.distinct_id")}
          AND ${measured("e.person_id")}
      )`,
    )
  }
  if (names.has("facts")) {
    // Delivery retries are identical. Different payloads sharing a fact ID
    // invalidate every copy, even when the conflict lies outside a report range.
    // Name the columns: Cloudflare adds __ingest_ts, which differs per delivery.
    ctes.push(
      `ws_payloads AS (SELECT DISTINCT ${factColumns} FROM waymark.facts WHERE ${scope})`,
      `ws_checked_facts AS (
        SELECT f.*, COUNT(*) OVER (PARTITION BY project_id, fact_id) AS payload_count FROM ws_payloads f
      )`,
      `"facts" AS (
        SELECT ${factColumns} FROM ws_checked_facts WHERE payload_count = 1
      )`,
    )
  }
  return ctes
}
