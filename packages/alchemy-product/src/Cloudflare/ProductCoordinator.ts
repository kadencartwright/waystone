import { CommitBarrier } from "@alchemy.run/cloudflare/Basin/CommitBarrier";
import type { SqlClient } from "@alchemy.run/cloudflare/Basin/Sql";
import {
  AppendOutbox,
  type AtomicDatabase,
  statement,
} from "@alchemy.run/cloudflare/D1/AppendOutbox";
import { DemandScheduler, type DemandMode } from "@alchemy.run/cloudflare/Workers/DemandScheduler";
import { compileForBasin } from "@alchemy.run/ontology/BasinView";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as S from "effect/Schema";
import { productBasinViewSchema, type Lane, type Scope, scopeKey } from "../Contracts.ts";
import { RecentRow } from "../Domain/ProjectControl.ts";
import { ProfileStore } from "./ProfileStore.ts";
export interface Lake {
  sql: SqlClient;
  visibilityDelayMs?: number;
  send(table: Lane, rows: readonly Record<string, unknown>[]): Promise<void>;
  head?(table: Lane): Promise<string | undefined>;
}
const lanes: Lane[] = ["events_v1", "changes_v1"];
const quote = (v: string) => "'" + v.replaceAll("'", "''") + "'";
export function ProductCoordinator(
  db: AtomicDatabase,
  scope: Scope,
  lake: Lake,
  alarm: Parameters<typeof DemandScheduler>[3],
  mode: DemandMode = "repairSweep",
  now = Date.now,
  batchLimit?: number,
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
  return { ...store, drain, repair, recent };
}
