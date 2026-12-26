import { statement, type AtomicDatabase } from "@alchemy.run/cloudflare/D1/AppendOutbox";
import * as Domain from "@alchemy.run/domain";
import type { Vault } from "@alchemy.run/domain/Vault";
import {
  ProductCoordinator,
  type Lake,
} from "@waystone/alchemy-product/Cloudflare/ProductCoordinator";
import type { Runtime } from "@waystone/alchemy-product/Cloudflare/Mount";
import { ProductConsole } from "@waystone/alchemy-product/Console";
import { scopeKey } from "@waystone/alchemy-product/Contracts";
import { ProductApi, RecentEvents } from "@waystone/alchemy-product/Domain/ProjectControl";
import { ProductEvent } from "@waystone/alchemy-product/Events";
import { Identity } from "@waystone/alchemy-product/Identity";
import { AnalyticsMcp, checkToolSchemaDrift } from "@waystone/alchemy-product/Mcp";
import { Subject, purposes, type ErasurePlan } from "@waystone/alchemy-product/Privacy";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import { RpcGroup, RpcSerialization, RpcServer } from "effect/rpc";
import * as S from "effect/Schema";

export const { device, account } = Identity.namespaces("device", "account");
export const DocViewed = ProductEvent.browser("DocViewed", {
  path: S.Literals(["/", "/quickstart"]),
});
export const settings = { project: "docs", tenant: "demo", events: [DocViewed] };
export const ApiKeyCreated = ProductEvent.server("ApiKeyCreated", {
  environment: S.Literals(["test", "live"]),
});

// Only trusted code supplies the event envelope. Never collect the key itself.
export function created(uuid: string, at: number, owner = account("42")) {
  return {
    source: "server" as const,
    subject: owner,
    uuid,
    at,
    name: ApiKeyCreated.name,
    properties: ApiKeyCreated.parse({ environment: "test" }),
  };
}

export { purposes };

// Repair is already inside the durable alarm. A prompt wake here would spin
// while a previous send is leased. Drain schedules its own earliest retry.
export function alarmHandler(
  db: AtomicDatabase,
  lake: Lake,
  arm: (at: number) => Promise<void>,
  now = Date.now,
) {
  const app = ProductCoordinator(
    db,
    settings,
    lake,
    { arm, wake: async () => {} },
    "preArmedPermit",
    now,
  );
  return async () => {
    await app.repair();
    await app.drain();
  };
}

export class DeliveryPending extends Error {}
// The demo has one authenticated account and its one known device. Keep terminal
// fences and opaque delivery receipts. Never delete rows under an active lease.
export function eraseDemo(
  app: Runtime,
  db: AtomicDatabase,
  vault: Vault["Service"],
  journal: Pick<ErasurePlan, "load" | "checkpoint">,
) {
  const ids = [account("42"), device("42")];
  const shred = Subject.vault(vault, Effect.runPromise);
  return Subject.erase(ids[0], {
    ...journal,
    async block() {
      for (const purpose of ["analytics", ...purposes.filter((p) => p !== "analytics")]) {
        for (const id of ids) {
          const current = await app.consent(id, purpose);
          if (current?.permission !== "erase")
            await app.permission(id, current?.revision ?? 0, "erase", purpose);
        }
      }
    },
    async purge() {
      const scope = scopeKey(settings);
      const [pending] = await db.batch([
        statement(
          `SELECT 1 FROM append_log WHERE scope=? AND kind IN ('event','profile','link')
          AND (json_extract(body,'$.subject') IN (?,?) OR json_extract(body,'$.distinct_id') IN (?,?))
          LIMIT 1`,
          scope,
          ...ids,
          ...ids,
        ),
      ]);
      if (pending.length) throw new DeliveryPending();
      await db.batch([
        ...ids.map((id) =>
          statement("DELETE FROM profiles WHERE scope=? AND subject=?", scope, id),
        ),
        statement(
          "DELETE FROM identity_claims WHERE scope=? AND member=? AND owner=?",
          scope,
          ids[1],
          ids[0],
        ),
      ]);
    },
    async shred() {
      for (const id of ids) await shred(id);
    },
    // No snapshot inventory or rewrite provider here. Stop at operationally_purged.
  });
}

export const Reply = S.Array(S.Struct({ event: S.String, count: S.Int }));
export const columns = ["event", "count"] as const;
class RecentCounts extends Domain.Query("RecentCounts", { input: {}, success: Reply }) {}
class Reports extends Domain.Model("Reports", { aggregates: [], queries: [RecentCounts] }) {}
export class ReportsApi extends Domain.Api("DocsReports", {
  model: Reports,
  commands: [],
  views: [],
  streams: [],
  queries: ["RecentCounts"],
}) {}

export const explorer = () => ProductConsole.from(ProductApi);
export function host(app: Runtime) {
  checkToolSchemaDrift(Reply, columns);
  const mcp = AnalyticsMcp.serve(ReportsApi, { RecentCounts: columns }, "/_product/mcp");
  const counts = RecentCounts.toLayer(
    Effect.succeed(() =>
      Effect.promise(async () => {
        const totals = new Map<string, number>();
        for (const { event } of await app.recent()) totals.set(event, (totals.get(event) ?? 0) + 1);
        return Array.from(totals, ([event, count]) => ({ event, count }));
      }),
    ),
  );
  const group = RpcGroup.make(RecentEvents.rpc);
  const rpc = RpcServer.layerHttp({ group, path: "/_product/rpc", protocol: "http" }).pipe(
    Layer.provide(group.toLayer({ RecentEvents: () => Effect.promise(app.recent) })),
    Layer.provide(RpcSerialization.layerNdjson),
  );
  return HttpRouter.toWebHandler(
    Layer.merge(
      rpc,
      mcp.http.pipe(Layer.provide(Reports.layer(counts)), Layer.provide(Domain.InMemory)),
    ),
    { disableLogger: true },
  );
}
