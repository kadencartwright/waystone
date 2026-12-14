import { mac } from "./common.js"
import { identifier } from "./studioSql.js"
import type { StudioCatalog } from "../core/studio.js"

export type Erase = {
  op: "erase"
  scope: "operational" | "historical"
  ids: string[]
  subjects: string[]
  units: string[]
  sources: StudioCatalog["sources"]
}

// Retain only environment-private tombstones. A lagging lake read or an
// already leased queue page must not reconstruct a deleted person's history.
export class WarehousePrivacy {
  constructor(
    private db: SqlStorage,
    private kv: SyncKvStorage,
  ) {
    db.exec(
      "CREATE TABLE IF NOT EXISTS ws_fact_owner(fact_id TEXT PRIMARY KEY REFERENCES experiment_facts(fact_id) ON DELETE CASCADE, subject TEXT NOT NULL)",
    )
    db.exec("CREATE INDEX IF NOT EXISTS ws_fact_subject ON ws_fact_owner(subject)")
  }

  denied() {
    const key = this.kv.get<string>("erasure-key")
    return (id: unknown, subject?: unknown) =>
      !!key &&
      ((typeof id === "string" && this.kv.get("erased/id/" + mac(key, [id])) === true) ||
        (typeof subject === "string" && subject && this.kv.get("erased/subject/" + subject) === true))
  }

  purge(t: Erase) {
    const key = this.kv.get<string>("erasure-key") ?? crypto.randomUUID()
    this.kv.put("erasure-key", key)
    for (const id of t.ids) this.kv.put("erased/id/" + mac(key, [id]), true)
    for (const subject of t.subjects) this.kv.put("erased/subject/" + subject, true)
    const ids = JSON.stringify(t.ids)
    const subjects = JSON.stringify(t.subjects)
    const byPerson = "user_id IN (SELECT value FROM json_each(?1))"
    const identity = byPerson + " OR distinct_id IN (SELECT value FROM json_each(?1))"
    const bySubject = "subject IN (SELECT value FROM json_each(?1))"
    const byEvent =
      byPerson +
      ` OR (event IN ('$identify','$create_alias') AND json_valid(properties)
      AND CAST(coalesce(json_extract(properties,'$.$anon_distinct_id'),json_extract(properties,'$.anon_distinct_id'),
        json_extract(properties,'$.$alias'),json_extract(properties,'$.alias')) AS TEXT) IN (SELECT value FROM json_each(?1)))`
    // Derived rows can outlive the source horizon. Invalidate fully even
    // when a base-table DELETE finds that the source has already expired.
    const affected = new Set<string>(["events", "experiment_facts"])
    this.db.exec("DELETE FROM ws_identity_map WHERE " + identity, ids)
    this.db.exec("DELETE FROM ws_events WHERE " + byEvent, ids)
    this.db.exec(
      "DELETE FROM experiment_facts WHERE fact_id IN (SELECT fact_id FROM ws_fact_owner WHERE " +
        bySubject +
        ")",
      subjects,
    )
    for (let i = 0; i < t.units.length; i += 500)
      this.db.exec(
        "DELETE FROM experiment_facts WHERE unit IN (SELECT value FROM json_each(?))",
        JSON.stringify(t.units.slice(i, i + 500)),
      )
    for (const { name, kind } of t.sources) {
      if (name === "events" || !kind.startsWith("lake-") || !this.kv.get("table/" + name)) continue
      identifier(name)
      const filter = kind === "lake-identities" ? identity : kind === "lake-events" ? byEvent : bySubject
      this.db.exec('DELETE FROM "' + name + '" WHERE ' + filter, kind === "lake-facts" ? subjects : ids)
      affected.add(name)
    }
    return affected
  }
}
