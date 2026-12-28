import {
  AppendOutbox,
  statement as sql,
  requireRow,
  type AtomicDatabase,
  type Statement,
} from "@alchemy.run/cloudflare/D1/AppendOutbox";
import * as Data from "effect/Data";
import { type EventRow, type Scope, scopeKey, change, type ChangeRow } from "../Contracts.ts";
import { Capture, type InputEvent } from "../Events.ts";
import { type Cell, reduceTraits } from "../Identity.ts";
import { receipt, type Permission, type Consent } from "../Privacy.ts";
export class CaptureError extends Data.TaggedError("CaptureError")<{ status: 400 | 403 | 409 }> {}
async function digest(input: unknown) {
  const stable = JSON.stringify(input, (_, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  );
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(stable)),
  );
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}
export interface Scheduler {
  before(now: number): Promise<Statement[]>;
  wake(): Promise<void>;
}
export interface Delta {
  traits?: Record<string, Omit<Cell, "version">>;
  member?: string;
}
export function ProfileStore(
  db: AtomicDatabase,
  scope: Scope,
  scheduler: Scheduler,
  direct: (rows: EventRow[]) => Promise<void>,
  now = Date.now,
) {
  const key = scopeKey(scope),
    events = AppendOutbox(key, "events_v1"),
    changes = AppendOutbox(key, "changes_v1");
  const read = (subject: string, purpose = "analytics") =>
    sql(
      "SELECT revision,permission FROM consent_fences WHERE scope=? AND subject=? AND purpose=?",
      key,
      subject,
      purpose,
    );
  const allowed = `NOT EXISTS(SELECT 1 FROM identity_claims i WHERE i.scope=? AND i.member=?
    AND NOT EXISTS(SELECT 1 FROM consent_fences o WHERE o.scope=i.scope AND o.subject=i.owner
      AND o.purpose='analytics' AND o.permission='grant'))`;
  const append = (row: ChangeRow) => [
    changes.register("lake"),
    ...changes.append(row.kind, row.logical_id, JSON.stringify(row)),
  ];
  async function consent(subject: string, purpose = "analytics") {
    const [rows] = await db.batch([read(subject, purpose)]);
    return rows[0] as Consent | undefined;
  }
  async function commit(statements: Statement[]) {
    await db.batch([...(await scheduler.before(now())), ...statements]);
    // The write is already durable. A missed prompt wake is recovered by the permit or sweep.
    await scheduler.wake().catch(() => undefined);
  }
  async function permission(
    subject: string,
    expected: number,
    action: Permission,
    purpose = "analytics",
    sourceRevision?: number,
  ) {
    if (
      sourceRevision !== undefined &&
      ((await consent(subject, "flags"))?.revision ?? 0) >= sourceRevision
    )
      throw new CaptureError({ status: 409 });
    const value = receipt(await consent(subject, purpose), expected, action);
    const id = await digest([key, purpose, subject, value.revision]);
    const denial = change(
      scope,
      purpose === "analytics" ? "denial" : "receipt",
      id,
      subject,
      value.revision,
      now(),
      {
        denied: action !== "grant",
        denial_reason: action,
        payload_json: JSON.stringify({ purpose }),
      },
    );
    await commit([
      ...(sourceRevision === undefined
        ? []
        : [
            requireRow(
              "COALESCE((SELECT revision FROM consent_fences WHERE scope=? AND subject=? AND purpose='flags'),0)<?",
              key,
              subject,
              sourceRevision,
            ),
            sql(
              "INSERT OR REPLACE INTO consent_fences VALUES(?,?,?,?,?)",
              key,
              subject,
              "flags",
              sourceRevision,
              action,
            ),
          ]),
      requireRow(
        "COALESCE((SELECT revision FROM consent_fences WHERE scope=? AND subject=? AND purpose=?),0)=?",
        key,
        subject,
        purpose,
        expected,
      ),
      sql(
        "INSERT OR REPLACE INTO consent_fences VALUES(?,?,?,?,?)",
        key,
        subject,
        purpose,
        value.revision,
        action,
      ),
      ...(purpose === "analytics" && action !== "grant"
        ? [
            sql(
              `DELETE FROM rollout_visitors WHERE scope=? AND (subject=? OR subject IN
          (SELECT member FROM identity_claims WHERE scope=? AND owner=?))`,
              key,
              subject,
              key,
              subject,
            ),
          ]
        : []),
      ...append(denial),
    ]);
    return value;
  }
  const existing = (event: InputEvent) =>
    sql(
      "SELECT digest FROM capture_receipts WHERE scope=? AND producer=? AND uuid=? AND expires>?",
      key,
      event.source,
      event.uuid,
      now(),
    );
  const granted = (subject: string, revision: number) =>
    requireRow(
      "EXISTS(SELECT 1 FROM consent_fences WHERE scope=? AND subject=? AND purpose='analytics' AND permission='grant' AND revision=?)",
      key,
      subject,
      revision,
    );
  async function capture(
    event: InputEvent,
    delta: Delta = {},
    revision?: number,
    projection: readonly Statement[] = [],
  ) {
    if (
      !scope.project ||
      !scope.tenant ||
      !event.subject ||
      !event.uuid ||
      !event.name ||
      !Number.isSafeInteger(event.at) ||
      ("tenant" in event && event.tenant !== scope.tenant)
    )
      throw new CaptureError({ status: 400 });
    const fast = Capture.route(event) === "direct";
    const gate = sql(
      `SELECT revision,permission FROM consent_fences WHERE scope=? AND subject=? AND purpose='analytics' AND ${allowed}`,
      key,
      event.subject,
      key,
      event.subject,
    );
    const [fence, old = [], profile = [], memberFence = []] = await db.batch([
      gate,
      ...(fast
        ? []
        : [
            existing(event),
            sql(
              "SELECT version,traits FROM profiles WHERE scope=? AND subject=?",
              key,
              event.subject,
            ),
            ...(delta.member ? [read(delta.member)] : []),
          ]),
    ]);
    const current = fence[0];
    if (
      current?.permission !== "grant" ||
      (revision !== undefined && current.revision !== revision)
    )
      throw new CaptureError({ status: 403 });
    const hash = await digest([key, event, delta]);
    const replay = (row: Record<string, unknown>) => {
      if (row.digest !== hash) throw new CaptureError({ status: 409 });
      return { replay: true };
    };
    if (old.length) return replay(old[0]);
    const received = now();
    const row: EventRow = {
      project_id: scope.project,
      tenant_id: scope.tenant,
      source: event.source,
      subject: event.subject,
      uuid: event.uuid,
      event: event.name,
      distinct_id: event.subject,
      is_identified: !fast,
      session_id: null,
      device_id: fast ? event.subject : null,
      occurred_at_ms: event.at,
      received_at_ms: received,
      wire_rev: 1,
      payload_digest: hash,
      properties_json: JSON.stringify(event.properties),
    };
    if (fast) {
      if (delta.traits || delta.member) throw new CaptureError({ status: 400 });
      await direct([row]);
      // Consent may have changed while the stream was accepting the event.
      // Ordinary telemetry still executes no operational writes.
      if (projection.length) {
        try {
          await db.batch([
            granted(event.subject, Number(current.revision)),
            requireRow(allowed, key, event.subject),
            ...projection,
          ]);
        } catch (error) {
          const [[latest]] = await db.batch([gate]);
          if (latest?.permission !== "grant" || latest.revision !== current.revision)
            throw new CaptureError({ status: 403 });
          throw error;
        }
      }
      return { replay: false };
    }
    const base = Number(profile[0]?.version ?? 0),
      version = base + 1;
    const statements = [
      granted(event.subject, Number(current.revision)),
      requireRow(allowed, key, event.subject),
      sql(
        "DELETE FROM capture_receipts WHERE scope=? AND producer=? AND uuid=? AND expires<=?",
        key,
        event.source,
        event.uuid,
        received,
      ),
      sql(
        "INSERT INTO capture_receipts VALUES(?,?,?,?,?)",
        key,
        event.source,
        event.uuid,
        hash,
        received + 72 * 3600000,
      ),
      events.register("lake"),
      ...events.append("event", hash, JSON.stringify(row)),
      ...append(change(scope, "receipt", hash, event.subject, version, received)),
      // A receipt suppresses retries, so it must also fence the audience projection.
      ...projection,
    ];
    if (delta.traits) {
      const updated = reduceTraits(
        new Map(JSON.parse(typeof profile[0]?.traits === "string" ? profile[0].traits : "[]")),
        Object.entries(delta.traits).map(([k, v]) => [k, { ...v, version }]),
      );
      const traits = JSON.stringify([...updated]);
      statements.push(
        requireRow(
          "COALESCE((SELECT version FROM profiles WHERE scope=? AND subject=?),0)=?",
          key,
          event.subject,
          base,
        ),
        sql("INSERT OR REPLACE INTO profiles VALUES(?,?,?,?)", key, event.subject, version, traits),
        ...append(
          change(scope, "profile", hash + ":profile", event.subject, version, received, {
            payload_json: JSON.stringify(
              Object.fromEntries(
                [...updated]
                  .filter(([, cell]) => cell.op !== "unset")
                  .map(([k, cell]) => [k, cell.value]),
              ),
            ),
          }),
        ),
      );
    }
    if (delta.member) {
      const member = delta.member;
      if (memberFence[0]?.permission !== "grant") throw new CaptureError({ status: 403 });
      if (member === event.subject) throw new CaptureError({ status: 409 });
      statements.push(
        granted(member, Number(memberFence[0].revision)),
        requireRow(
          "NOT EXISTS(SELECT 1 FROM identity_claims WHERE scope=? AND ((member=? AND owner<>?) OR member=? OR owner=?))",
          key,
          member,
          event.subject,
          event.subject,
          member,
        ),
        sql("INSERT OR IGNORE INTO identity_claims VALUES(?,?,?)", key, member, event.subject),
        requireRow(
          "(SELECT COUNT(*) FROM identity_claims WHERE scope=? AND owner=?)<=512",
          key,
          event.subject,
        ),
        ...append(
          change(scope, "link", hash + ":link", member, version, received, {
            person_id: event.subject,
          }),
        ),
      );
    }
    try {
      await commit(statements);
    } catch (error) {
      const [saved, owner] = await db.batch([
        existing(event),
        sql(
          "SELECT owner FROM identity_claims WHERE scope=? AND member=?",
          key,
          delta.member ?? "",
        ),
      ]);
      if (saved.length) return replay(saved[0]);
      if (owner.length && owner[0].owner !== event.subject) throw new CaptureError({ status: 409 });
      throw error;
    }
    return { replay: false };
  }
  async function appendFact(row: ChangeRow) {
    if (row.kind !== "fact" || row.project_id !== scope.project || row.tenant_id !== scope.tenant)
      throw new CaptureError({ status: 400 });
    await commit(append(row));
  }
  return { capture, permission, consent, appendFact };
}
