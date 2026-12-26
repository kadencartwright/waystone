import { identifier } from "../internal/studioSql.ts"
import type { StudioCatalog } from "../internal/studio.ts"

export type Erase = {
  op: "erase"
  scope: "operational" | "historical"
  ids: string[]
  subjects: string[]
  units: string[]
  sources: StudioCatalog["sources"]
}

// Count logical rows in the target table. Cursor write totals also include
// index operations and cascading deletes such as ws_fact_owner.
export function changedRows(db: SqlStorage, sql: string, ...bindings: SqlStorageValue[]) {
  db.exec(sql, ...bindings)
  return db.exec<{ n: number }>("SELECT changes() AS n").one().n
}

// Projection strips these properties. Older rows and lake imports can still
// carry aliases, so index just those links for operational erasure.
const alias = `CASE WHEN event IN ('$identify','$create_alias') AND json_valid(properties)
  THEN CAST(coalesce(json_extract(properties,'$.$anon_distinct_id'),json_extract(properties,'$.anon_distinct_id'),
    json_extract(properties,'$.$alias'),json_extract(properties,'$.alias')) AS TEXT) END`

// Retain only environment-private tombstones. A lagging lake read or an
// already leased queue page must not reconstruct a deleted person's history.
export class WarehousePrivacy {
  constructor(
    private db: SqlStorage,
    private kv: SyncKvStorage,
    private mac: (key: string, parts: string[]) => string,
  ) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS ws_fact_owner(fact_id TEXT PRIMARY KEY REFERENCES experiment_facts(fact_id) ON DELETE CASCADE, subject TEXT NOT NULL)",
    )
    db.exec("CREATE INDEX IF NOT EXISTS ws_fact_subject ON ws_fact_owner(subject)")
    db.exec(`CREATE INDEX IF NOT EXISTS ws_alias ON ws_events(${alias}) WHERE ${alias} IS NOT NULL`)
  }

  denied() {
    const key = this.kv.get<string>("erasure-key")
    return (id: unknown, subject?: unknown) =>
      !!key &&
      ((typeof id === "string" && this.kv.get("erased/id/" + this.mac(key, [id])) === true) ||
        (typeof subject === "string" && subject && this.kv.get("erased/subject/" + subject) === true))
  }

  purge(t: Erase) {
    const key = this.kv.get<string>("erasure-key") ?? crypto.randomUUID()
    this.kv.put("erasure-key", key)
    for (const id of t.ids) this.kv.put("erased/id/" + this.mac(key, [id]), true)
    for (const subject of t.subjects) this.kv.put("erased/subject/" + subject, true)
    const ids = JSON.stringify(t.ids)
    const subjects = JSON.stringify(t.subjects)
    const byPerson = "user_id IN (SELECT value FROM json_each(?1))"
    const identity = byPerson + " OR distinct_id IN (SELECT value FROM json_each(?1))"
    const bySubject = "subject IN (SELECT value FROM json_each(?1))"
    const byEvent = byPerson + ` OR ${alias} IN (SELECT value FROM json_each(?1))`
    // Derived rows can outlive the source horizon. Invalidate fully even
    // when a base-table DELETE finds that the source has already expired.
    const removed = new Map<string, number>()
    this.db.exec("DELETE FROM ws_identity_map WHERE " + identity, ids)
    removed.set("events", changedRows(this.db, "DELETE FROM ws_events WHERE " + byEvent, ids))
    let facts = changedRows(
      this.db,
      "DELETE FROM experiment_facts WHERE fact_id IN (SELECT fact_id FROM ws_fact_owner WHERE " +
        bySubject +
        ")",
      subjects,
    )
    for (let i = 0; i < t.units.length; i += 500)
      facts += changedRows(
        this.db,
        "DELETE FROM experiment_facts WHERE unit IN (SELECT value FROM json_each(?))",
        JSON.stringify(t.units.slice(i, i + 500)),
      )
    removed.set("experiment_facts", facts)
    for (const { name, kind } of t.sources) {
      if (name === "events" || !kind.startsWith("lake-") || !this.kv.get("table/" + name)) continue
      identifier(name)
      const filter = kind === "lake-identities" ? identity : kind === "lake-events" ? byEvent : bySubject
      removed.set(
        name,
        changedRows(
          this.db,
          'DELETE FROM "' + name + '" WHERE ' + filter,
          kind === "lake-facts" ? subjects : ids,
        ),
      )
    }
    return removed
  }
}
