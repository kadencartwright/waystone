import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import type { Capture, Delivery } from "@waystone/protocol/contract";

type Action = "prepare" | "purge";
export type ErasureResponse =
  { ids: string[] } | { status: number; message: string };

// Keep the secret with this journal. Ingestion credentials can rotate without
// disabling suppression, and the markers cannot be joined across projects.
export class Privacy {
  private key?: Uint8Array;
  constructor(
    private sql: SqlStorage,
    private kv: SyncKvStorage,
  ) {
    this.key = kv.get<Uint8Array>("suppression-key");
    sql.exec(
      "CREATE TABLE IF NOT EXISTS suppressed(token TEXT PRIMARY KEY) WITHOUT ROWID;" +
        "CREATE TABLE IF NOT EXISTS consent(token TEXT PRIMARY KEY, revision INTEGER NOT NULL, allowed INTEGER NOT NULL) WITHOUT ROWID",
    );
  }

  private token(id: string) {
    return bytesToHex(hmac(sha256, this.key!, utf8ToBytes(id)));
  }

  blocked(event: Capture) {
    if (!this.key) return false;
    // Bridged captures were checked in D1 at acceptance. A later withdrawal
    // cannot invalidate a previously accepted delivery, but erasure still does.
    const direct =
      event.provenance?.source !== "browser" &&
      event.provenance?.source !== "server";
    return [event.distinctId, event.anonymousId, event.alias].some((id) => {
      if (!id) return false;
      const token = this.token(id);
      if (
        this.sql.exec("SELECT 1 FROM suppressed WHERE token=?", token).toArray()
          .length
      )
        return true;
      if (!direct) return false;
      const owner = this.sql
        .exec<{ person: string }>("SELECT person FROM links WHERE member=?", id)
        .toArray()[0]?.person;
      return (
        this.sql
          .exec(
            "SELECT 1 FROM consent WHERE allowed=0 AND token IN (?,?)",
            token,
            owner ? this.token(owner) : token,
          )
          .toArray().length > 0
      );
    });
  }

  consent(id: string, allowEvents: boolean, revision: number): ErasureResponse {
    this.key ??= crypto.getRandomValues(new Uint8Array(32));
    this.kv.put("suppression-key", this.key);
    const token = this.token(id);
    if (
      this.sql.exec("SELECT 1 FROM suppressed WHERE token=?", token).toArray()
        .length
    )
      return allowEvents
        ? { status: 409, message: "Retired identity" }
        : { ids: [id] };
    const applied = this.sql.exec(
      `INSERT INTO consent VALUES(?,?,?)
      ON CONFLICT(token) DO UPDATE SET revision=excluded.revision, allowed=excluded.allowed
      WHERE excluded.revision>consent.revision OR (excluded.revision=consent.revision AND excluded.allowed=consent.allowed)`,
      token,
      revision,
      Number(allowEvents),
    );
    return applied.rowsWritten
      ? { ids: [id] }
      : { status: 409, message: "Superseded consent" };
  }

  erase(id: string, op: Action): ErasureResponse {
    // A retired device ID is not sufficient authority to delete its owner.
    if (
      this.sql.exec("SELECT 1 FROM links WHERE member=?", id).toArray().length
    )
      return { status: 409, message: "Use the canonical account ID" };
    const ids = [
      id,
      ...this.sql
        .exec<{ member: string }>("SELECT member FROM links WHERE person=?", id)
        .toArray()
        .map((row) => row.member),
    ];
    if (op === "prepare") {
      this.key ??= crypto.getRandomValues(new Uint8Array(32));
      this.kv.put("suppression-key", this.key);
      for (const member of ids) {
        this.sql.exec("DELETE FROM consent WHERE token=?", this.token(member));
        this.sql.exec(
          "INSERT OR IGNORE INTO suppressed VALUES (?)",
          this.token(member),
        );
      }
      // Retain the links until D1 and Studio have been cleared. This makes a
      // retry after a lost response enumerate exactly the same aliases.
      return { ids };
    }
    if (
      !this.key ||
      !this.sql
        .exec("SELECT 1 FROM suppressed WHERE token=?", this.token(id))
        .toArray().length
    )
      return { status: 409, message: "Prepare erasure first" };
    const members = new Set(ids);
    const retain = (row: { distinct_id: string; person_id: string }) =>
      !members.has(row.person_id) && !members.has(row.distinct_id);
    // Keep version sentinels even for empty batches to avoid version reuse.
    for (const row of this.sql.exec<{ version: number; payload: string }>(
      "SELECT version,payload FROM outbox ORDER BY version",
    )) {
      const batch = JSON.parse(row.payload) as Delivery;
      const events = batch.events.filter(retain);
      const identities = batch.identities.filter(retain);
      if (
        events.length === batch.events.length &&
        identities.length === batch.identities.length
      )
        continue;
      const payload = JSON.stringify({ events, identities });
      this.sql.exec(
        "UPDATE outbox SET payload=?,size=? WHERE version=?",
        payload,
        utf8ToBytes(payload).length,
        row.version,
      );
    }
    this.sql.exec("DELETE FROM links WHERE person=?", id);
    this.sql.exec("DELETE FROM people WHERE id=?", id);
    return { ids };
  }
}
