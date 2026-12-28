import { CommitBarrier } from "@alchemy.run/cloudflare/Basin/CommitBarrier";
import type { SqlClient } from "@alchemy.run/cloudflare/Basin/Sql";
import {
  AppendOutbox,
  type AtomicDatabase,
  type Statement,
  statement,
} from "@alchemy.run/cloudflare/D1/AppendOutbox";
import { DemandScheduler, type DemandMode } from "@alchemy.run/cloudflare/Workers/DemandScheduler";
import { compileForBasin } from "@alchemy.run/ontology/BasinView";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as S from "effect/Schema";
import { projectHits, projection, type RollingAudience } from "../Audiences.ts";
import { productBasinViewSchema, type Lane, type Scope, scopeKey } from "../Contracts.ts";
import { RecentRow } from "../Domain/ProjectControl.ts";
import type { InputEvent } from "../Events.ts";
import { evaluate as evaluateFlags, type Config, type Decision, type Json } from "../Flags.ts";
import type { Cell } from "../Identity.ts";
import { rolloutFlag, type RolloutPolicy } from "../Rollouts.ts";
import { RolloutStore } from "./RolloutStore.ts";
import { CaptureError, ProfileStore, type Delta } from "./ProfileStore.ts";
export interface Lake {
  sql: SqlClient;
  visibilityDelayMs?: number;
  send(table: Lane, rows: readonly Record<string, unknown>[]): Promise<void>;
  head?(table: Lane): Promise<string | undefined>;
}
export interface RollingAudienceDefinition extends RollingAudience {
  readonly key: string;
  readonly version?: number;
  readonly ttlDays?: number;
}
export interface RealtimeConfig {
  readonly flags?: Config;
  readonly rollouts?: readonly RolloutPolicy[];
  readonly audiences?: readonly RollingAudienceDefinition[];
}
const lanes: Lane[] = ["events_v1", "changes_v1"];
const quote = (v: string) => "'" + v.replaceAll("'", "''") + "'";
const stmtAdapter = {
  prepare: (sql: string) => ({
    bind: (...params: (string | number)[]): Statement => statement(sql, ...params),
  }),
};
export function ProductCoordinator(
  db: AtomicDatabase,
  scope: Scope,
  lake: Lake,
  alarm: Parameters<typeof DemandScheduler>[3],
  mode: DemandMode = "repairSweep",
  now = Date.now,
  batchLimit?: number,
  realtime?: RealtimeConfig,
) {
  const key = scopeKey(scope);
  if (
    !scope.tenant ||
    !scope.project ||
    Array.from(scope.tenant + scope.project).some((c) => c.charCodeAt(0) < 32)
  )
    throw new Error("Invalid product scope");
  const scheduler = DemandScheduler(db, key, mode, alarm);
  const store = ProfileStore(db, scope, scheduler, (rows) => lake.send("events_v1", rows), now);
  const policies = realtime?.rollouts ?? [];
  const rollouts = RolloutStore(db, key, policies, now);
  if (policies.some((p) => realtime?.flags?.flags.some((f) => f.key === p.flag)))
    throw Error("Rollout keys must be distinct from static flag keys");
  const configuredAudiences = realtime?.audiences ?? [];
  const matchingAudiences = (event: InputEvent) =>
    configuredAudiences.filter(
      (a) => a.event === event.name && (!a.source || a.source === event.source),
    );
  async function capture(event: InputEvent, delta: Delta = {}, revision?: number) {
    const matched = matchingAudiences(event);
    const observation = policies.length ? rollouts.observation(event) : undefined;
    if (!matched.length && !observation)
      return { ...(await store.capture(event, delta, revision)), realtimeUpdated: false };
    const ts = now();
    const at = event.source === "browser" ? ts : event.at;
    const ensure = matched.map((a) => {
      const version = a.version ?? 1;
      const ref = `${a.key}@${version}`;
      const expiresAt = ts + (a.ttlDays ?? 365) * 86_400_000;
      return statement(
        `INSERT OR IGNORE INTO audiences(env,key,version,ref,kind,event,min_count,window_ms,source,created_at,expires_at)
         VALUES(?,?,?,?,'rolling',?,?,?,?,0,?)`,
        key,
        a.key,
        version,
        ref,
        a.event,
        a.minCount,
        a.windowMs,
        a.source ?? null,
        expiresAt,
      );
    });
    const hits = matched.length
      ? projectHits(
          stmtAdapter,
          key,
          event.subject,
          `${event.source}:${event.uuid}`,
          event.name,
          at,
          ts,
          event.source,
        )
      : [];
    try {
      const result = await store.capture(event, delta, revision, [
        ...ensure,
        ...hits,
        ...(observation?.projection ?? []),
      ]);
      return { ...result, realtimeUpdated: !result.replay && matched.length > 0 };
    } catch (error) {
      if (observation && !(error instanceof CaptureError)) await observation.unavailable();
      throw error;
    }
  }
  async function evaluate(
    subject: string,
    attributes?: Record<string, Json>,
    keys?: string[],
  ): Promise<{ version: number; decisions: Record<string, Decision> }> {
    const base = realtime?.flags;
    if (!base && !policies.length) return { version: 0, decisions: {} };
    const ts = now();
    const [audienceRows, profileRows] = await db.batch([
      statement(`SELECT ${projection} FROM (SELECT ?2 AS env, ?3 AS subject) s`, ts, key, subject),
      statement("SELECT traits FROM profiles WHERE scope=? AND subject=?", key, subject),
    ]);
    const refsRaw = audienceRows[0]?.refs;
    const audiences = typeof refsRaw === "string" ? (JSON.parse(refsRaw) as string[]) : [];
    const traitsRaw = profileRows[0]?.traits;
    const cells: [string, Cell][] = typeof traitsRaw === "string" ? JSON.parse(traitsRaw) : [];
    const storedTraits = Object.fromEntries(
      cells.filter(([, cell]) => cell.op !== "unset").map(([k, cell]) => [k, cell.value as Json]),
    );
    const staged = await Promise.all(
      policies.map(async ({ flag }) => {
        const assignment = await rollouts.assign(flag, subject);
        return rolloutFlag(flag, assignment.variant === "candidate");
      }),
    );
    const decisions = evaluateFlags(
      { ...base, segments: base?.segments ?? {}, flags: [...(base?.flags ?? []), ...staged] },
      { id: subject, attributes: { ...storedTraits, ...attributes, audiences } },
      { keys, now: ts },
    );
    return { version: 1, decisions };
  }
  async function drain() {
    for (const lane of lanes) {
      const field = lane === "events_v1" ? "payload_digest" : "logical_id";
      const result = await CommitBarrier(
        db,
        key,
        lane,
        "lake",
        {
          batchLimit,
          visibilityDelayMs: lake.visibilityDelayMs,
          head: lake.head ? () => lake.head!(lane) : undefined,
          send: (rows) =>
            lake.send(
              lane,
              rows.map((r) =>
                lane === "changes_v1" ? { ...JSON.parse(r.body), seq: r.seq } : JSON.parse(r.body),
              ),
            ),
          async visible(rows) {
            const query = `SELECT DISTINCT ${field} FROM product.${lane} WHERE project_id=${quote(scope.project)} AND tenant_id=${quote(scope.tenant)} AND ${field} IN (${rows.map((r) => quote(r.logical_id)).join(",")})`;
            const result = await Effect.runPromise(
              lake.sql.queryBounded(query, { maxRows: rows.length }),
            );
            return result.rows.map((r) => String(r[field]));
          },
        },
        now(),
      );
      if (result.pending) await alarm.arm(result.retryAt ?? now() + 1);
    }
  }
  async function repair() {
    await Promise.all(policies.map((p) => rollouts.status(p.flag)));
    await scheduler.repair([
      ...lanes.map((lane) => AppendOutbox(key, lane).pending("lake")),
      statement(
        "DELETE FROM capture_receipts WHERE rowid IN (SELECT rowid FROM capture_receipts WHERE expires<=? LIMIT 500)",
        now(),
      ),
    ]);
  }
  async function recent() {
    const view = compileForBasin(
      { ...scope, namespace: "product" },
      ["event", "source", "uuid", "subject", "person_id", "occurred_at_ms", "properties_json"],
      productBasinViewSchema,
    );
    if (view.problems.length) throw new Error("Invalid view");
    const result = await Effect.runPromise(
      lake.sql.queryBounded(view.sql + " ORDER BY occurred_at_ms DESC,uuid LIMIT 100", {
        maxRows: 100,
        orderBy: [{ column: "occurred_at_ms", direction: "desc" }, { column: "uuid" }],
      }),
    );
    if (!result.rows.length) return [];
    // Never trust an asynchronously propagated grant. Check current primary fences and links last.
    const ids = JSON.stringify([...new Set(result.rows.flatMap((r) => [r.subject, r.person_id]))]);
    const [grants] = await db.batch([
      statement(
        `SELECT f.subject FROM consent_fences f LEFT JOIN identity_claims i ON i.scope=f.scope AND i.member=f.subject
      WHERE f.scope=? AND f.subject IN (SELECT value FROM json_each(?)) AND f.purpose='analytics' AND f.permission='grant'
      AND (i.owner IS NULL OR EXISTS(SELECT 1 FROM consent_fences o WHERE o.scope=f.scope AND o.subject=i.owner AND o.permission='grant' AND o.purpose='analytics'))`,
        key,
        ids,
      ),
    ]);
    const permitted = new Set(grants.map((r) => r.subject));
    return result.rows
      .filter((r) => permitted.has(r.subject) && permitted.has(r.person_id))
      .map((r) =>
        Option.getOrThrow(S.decodeUnknownOption(RecentRow)({ ...r, consent: "granted" })),
      );
  }
  return { ...store, capture, evaluate, drain, repair, recent, rollouts };
}
