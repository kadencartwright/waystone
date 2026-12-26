import * as Domain from "@alchemy.run/domain";
import { Vault } from "@alchemy.run/domain/Vault";
import { bindings, primary, type Environment } from "@waystone/alchemy-product/Cloudflare/Bindings";
import { denied, mount } from "@waystone/alchemy-product/Cloudflare/Mount";
import { ProductCoordinator } from "@waystone/alchemy-product/Cloudflare/ProductCoordinator";
import type { ErasureStage, Purpose } from "@waystone/alchemy-product/Privacy";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import {
  alarmHandler,
  DeliveryPending,
  account,
  created,
  device,
  eraseDemo,
  host,
  purposes,
  settings,
} from "./product.ts";

type Env = Environment & { COORDINATOR: DurableObjectNamespace };
const session = { operator: true, subject: device("42") };
const docs = `<!doctype html><meta charset="utf-8"><title>Docs | Quickstart</title>
<main><h1>Docs / Quickstart</h1><p>Allow analytics to record this page and future visits.</p>
<button id="grant">Allow analytics</button> <button id="withdraw">Withdraw</button>
<a href="/_product/console">Open private explorer</a><p id="status"></p></main>
<script type="module">
import "/_product/waymark.js";
async function view() {
  await window.waymark.connect();
  await window.waymark.capture("DocViewed", { path: location.pathname });
}
for (const permission of ["grant", "withdraw"]) {
  document.getElementById(permission).onclick = async () => {
    window.waymark.reset();
    const {revision} = await (await fetch("/_product/session")).json();
    const r = await fetch("/_product/consent", { method:"POST", body:JSON.stringify({permission,revision}) });
    document.getElementById("status").textContent = r.ok ? "Saved " + permission : "Update failed";
    if (r.ok && permission === "grant") await view();
  };
}
await view();
</script>`;

export default {
  async fetch(request: Request, env: Env) {
    const { pathname, origin } = new URL(request.url);
    if (
      !env.PRODUCT_PASSWORD ||
      request.headers.get("authorization") !== "Basic " + btoa("operator:" + env.PRODUCT_PASSWORD)
    )
      return denied();
    const from = request.headers.get("origin");
    if (
      (from && from !== origin) ||
      (request.method === "POST" && pathname !== "/_product/mcp" && from !== origin)
    )
      return new Response(null, { status: 403 });
    if (pathname === "/" || pathname === "/quickstart")
      return new Response(docs, {
        headers: { "content-type": "text/html;charset=utf-8", "cache-control": "no-store" },
      });
    if (["/_product/waymark.js", "/_product/explorer.js"].includes(pathname))
      return env.ASSETS.fetch(request);
    // The hot path needs neither an object call nor a scheduler permit.
    if (["/_product/e", "/_product/session", "/_product/console"].includes(pathname)) {
      const unexpected = async () => {
        throw Error("Unexpected transactional operation");
      };
      const app = ProductCoordinator(
        primary(env),
        settings,
        bindings(env),
        { arm: unexpected, wake: unexpected },
        env.MODE,
      );
      return mount(settings, app, request, session);
    }
    return env.COORDINATOR.get(env.COORDINATOR.idFromName(settings.tenant)).fetch(request);
  },
};

// Local example only. Production should hold the wrapping root outside object storage.
async function localVault(storage: DurableObjectStorage) {
  const root = (await storage.get<string>("root")) ?? crypto.randomUUID() + crypto.randomUUID();
  await storage.put("root", root);
  const keys = Layer.succeed(Domain.KeyStore, {
    get: (id) =>
      Effect.promise(async () => Option.fromNullishOr(await storage.get<string>("key:" + id))),
    create: (id, key) =>
      Effect.promise(() =>
        storage.transaction(async (tx) => {
          const prior = await tx.get<string>("key:" + id);
          if (prior !== undefined) return prior;
          await tx.put("key:" + id, key);
          return key;
        }),
      ),
    destroy: (id) => Effect.promise(() => storage.put("key:" + id, Domain.DestroyedKey)),
    delete: (id) =>
      Effect.promise(async () => {
        await storage.delete("key:" + id);
      }),
  });
  return Effect.runPromise(
    Vault.pipe(
      Effect.provide(Domain.VaultLive),
      Effect.provide(keys),
      Effect.provide(Domain.RootKeyWrap(Redacted.make(root))),
    ),
  );
}

export class Coordinator {
  private readonly db;
  private readonly app;
  private readonly reports;
  private readonly drainer;
  constructor(
    private state: DurableObjectState,
    env: Env,
  ) {
    this.db = primary(env);
    const arm = async (at: number) => {
      const prior = await state.storage.getAlarm();
      if (prior === null || at < prior) await state.storage.setAlarm(at);
    };
    this.app = ProductCoordinator(
      this.db,
      settings,
      bindings(env),
      { arm, wake: () => arm(Date.now()) },
      env.MODE,
    );
    this.drainer = alarmHandler(this.db, bindings(env), arm);
    this.reports = host(this.app);
  }

  async alarm() {
    await this.state.blockConcurrencyWhile(this.drainer);
  }

  async fetch(request: Request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/_product/mcp" || pathname === "/_product/rpc")
      return this.reports.handler(request);
    if (request.method !== "POST") return new Response(null, { status: 404 });
    return this.state.blockConcurrencyWhile(async () => {
      const storage = this.state.storage;
      if (pathname === "/_product/erase") {
        const stage = await eraseDemo(this.app, this.db, await localVault(storage), {
          load: () => storage.get<ErasureStage>("stage"),
          checkpoint: (_, next) => storage.put("stage", next),
        }).catch((error) => {
          if (error instanceof DeliveryPending) return "blocked";
          throw error;
        });
        if (stage === "blocked")
          return Response.json({ stage }, { status: 202, headers: { "Retry-After": "10" } });
        return Response.json({ stage, historicalVerified: stage === "historical_verified" });
      }
      if (pathname === "/_product/consent") return mount(settings, this.app, request, session);
      if (pathname === "/_product/privacy") {
        const data = await request
          .json<{ principal: string; purpose: Purpose; revision: number; permission: string }>()
          .catch(() => null);
        if (
          !data ||
          !["device", "account"].includes(data.principal) ||
          !purposes.includes(data.purpose) ||
          !Number.isSafeInteger(data.revision) ||
          (data.permission !== "grant" && data.permission !== "withdraw")
        )
          return new Response(null, { status: 400 });
        const id = data.principal === "account" ? account("42") : session.subject;
        const current = await this.app.consent(id, data.purpose);
        if (current?.permission === "erase" || (current?.revision ?? 0) !== data.revision)
          return new Response(null, { status: 409 });
        return Response.json(
          await this.app.permission(id, data.revision, data.permission, data.purpose),
        );
      }
      if (pathname === "/demo/api-key") {
        if (
          (await this.app.consent(account("42")))?.permission !== "grant" ||
          (await this.app.consent(session.subject))?.permission !== "grant"
        )
          return new Response(null, { status: 403 });
        return Response.json(
          await this.app.capture(created(crypto.randomUUID(), Date.now()), {
            member: session.subject,
          }),
        );
      }
      return new Response(null, { status: 404 });
    });
  }
}
