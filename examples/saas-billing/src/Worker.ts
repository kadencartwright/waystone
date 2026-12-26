import * as CF from "@alchemy.run/cloudflare";
import { demandWake } from "@alchemy.run/cloudflare/Workers/DemandScheduler";
import * as DomainCloudflare from "@alchemy.run/domain/Cloudflare";
import {
  type Environment,
  stackProps,
} from "@waystone/alchemy-product/Cloudflare";
import { denied } from "@waystone/alchemy-product/Cloudflare/Mount";
import { CaptureError } from "@waystone/alchemy-product/Cloudflare/ProfileStore";
import {
  RecentEvents,
  RecentRow,
} from "@waystone/alchemy-product/Domain/ProjectControl";
import { makeCallback } from "alchemy/Callback";
import { RuntimeContext } from "alchemy/RuntimeContext";
import { WorkerEnvironment } from "alchemy/Workers/WorkerEnvironment";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Request from "effect/http/HttpServerRequest";
import * as Response from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as S from "effect/Schema";
import { Order, Pay, Payments, Billing, BillingApi } from "./Billing.model.ts";
import {
  customer,
  product,
  payment,
  snapshot,
  dailyRevenue,
  usage,
} from "./product.ts";

// Refresh the local fixture independently of requests for a particular tenant.
let demo: ReturnType<typeof snapshot> | undefined;
let endpoint: ReturnType<typeof dailyRevenue>;
function revenue() {
  if (!demo || Date.now() - demo.dataAt >= 60000) {
    demo = snapshot();
    endpoint = dailyRevenue(demo);
  }
  return endpoint;
}

class Coordinator extends CF.DurableObject<Coordinator>()(
  "ProductCoordinator",
  Effect.gen(function* () {
    const env = yield* WorkerEnvironment;
    return Effect.gen(function* () {
      const drain = Effect.gen(function* () {
        const run = Effect.runPromiseWith(
          yield* Effect.context<RuntimeContext>(),
        );
        const app = product.live(env as Environment, {
          arm: (at) => run(schedule(at)),
          wake: async () => {},
        });
        if (env.MODE === "preArmedPermit")
          yield* Effect.promise(() => app.repair());
        yield* Effect.promise(app.drain);
      });
      const retry = yield* makeCallback(
        "retry",
        (_: null): Effect.Effect<void, never, RuntimeContext> => drain,
      );
      function schedule(at: number) {
        return retry
          .schedule(String(at), { at, payload: null })
          .pipe(Effect.orDie);
      }
      const signal = yield* demandWake("append", drain);
      return { arm: schedule, wake: () => signal.wake.pipe(Effect.orDie) };
    }).pipe(Effect.provide(CF.DurableObjectCallbacks));
  }),
) {}

const runtime = Effect.gen(function* () {
  const env = yield* WorkerEnvironment;
  const objects = yield* Coordinator;
  return Effect.gen(function* () {
    const coordinator = objects.getByName(product.settings.project);
    const run = Effect.runPromiseWith(yield* Effect.context<RuntimeContext>());
    return product.live(env as Environment, {
      arm: (at) => run(coordinator.arm(at)),
      wake: () => run(coordinator.wake()),
    });
  });
});
const payments = Payments.toLayer(
  Effect.gen(function* () {
    const live = yield* runtime;
    return Effect.fn(function* (batch) {
      const app = yield* live;
      for (const { event, envelope } of batch) {
        yield* Effect.promise(async () => {
          try {
            await app.capture(
              payment(event, DateTime.toEpochMillis(envelope.at)),
            );
          } catch (error) {
            if (!(error instanceof CaptureError && error.status === 403))
              throw error;
          }
        });
      }
    });
  }),
);
const recent = RecentEvents.toLayer(
  Effect.gen(function* () {
    const live = yield* runtime;
    return Effect.fn(function* () {
      const app = yield* live;
      return S.decodeUnknownSync(S.Array(RecentRow))(
        yield* Effect.promise(app.recent),
      );
    });
  }),
);
const model = Billing.layer(Layer.merge(payments, recent)).pipe(
  Layer.provide(DomainCloudflare.layerDurableObjects()),
);
export default class Worker extends CF.Worker<Worker>()(
  "Billing",
  globalThis.__ALCHEMY_RUNTIME__
    ? { main: import.meta.url }
    : stackProps(import.meta.url),
  Effect.gen(function* () {
    const env = yield* WorkerEnvironment;
    const live = yield* runtime;
    const api = yield* BillingApi;
    const orders = yield* Order;
    return {
      scheduled: () =>
        Effect.gen(function* () {
          const app = yield* live;
          yield* Effect.promise(app.repair);
        }),
      fetch: Effect.gen(function* () {
        const req = yield* Request.HttpServerRequest;
        const request = yield* Request.toWeb(req).pipe(Effect.orDie);
        const url = new URL(request.url);
        const auth = request.headers.get("authorization");
        const operator =
          !!env.PRODUCT_PASSWORD &&
          auth === "Basic " + btoa("demo:" + env.PRODUCT_PASSWORD);
        // Local-only customer logins. Never accept a tenant from the request as identity.
        const tenantId = operator
          ? "A"
          : env.LOCAL_LAKE &&
            ["A", "B"].find((id) => auth === "Basic " + btoa(id + ":local"));
        if (!tenantId) return Response.fromWeb(denied());
        if (request.method === "GET" && url.pathname === "/usage") {
          const target = url.searchParams.get("tenantId") ?? tenantId;
          return Response.fromWeb(
            yield* Effect.promise(() => usage(revenue(), { tenantId }, target)),
          );
        }
        if (url.pathname === "/") return Response.html(home(operator));
        if (!operator) return Response.empty({ status: 403 });
        if (
          request.method === "POST" &&
          request.headers.get("origin") !== url.origin
        )
          return Response.empty({ status: 403 });
        if (
          url.pathname === "/_product/rpc" ||
          url.pathname === "/_product/rpc/"
        )
          return yield* api.fetch;
        if (
          ["/_product/explorer.js", "/_product/waymark.js"].includes(
            url.pathname,
          )
        )
          return Response.fromWeb(
            yield* Effect.promise(
              () => env.ASSETS.fetch(request) as Promise<globalThis.Response>,
            ),
          );
        const app = yield* live;
        if (url.pathname === "/pay" && request.method === "POST") {
          if (
            (yield* Effect.promise(() => app.consent(customer)))?.permission !==
            "grant"
          )
            return Response.empty({ status: 403 });
          yield* orders
            .send(
              new Pay({
                orderId: crypto.randomUUID(),
                customerId: "42",
                tenantId: "A",
                plan: "pro",
                cardLast4: "4242",
                amountCents: 2400,
                billingNote: "Never projected",
              }),
            )
            .pipe(Effect.orDie);
          return Response.empty({ status: 202 });
        }

        return Response.fromWeb(
          yield* Effect.promise(() =>
            product.mount(app, request, { subject: customer, operator: true }),
          ),
        );
      }),
    };
  }).pipe(Effect.provide(model)),
) {}
const home = (
  operator: boolean,
) => `<!doctype html><meta charset="utf-8"><title>Billing</title><style>body{margin:10vh auto;max-width:700px;font:18px system-ui;padding:20px}button,a{padding:10px;margin:6px}button{cursor:pointer}</style>
<h1>SaaS billing</h1><h2>Daily revenue · USD</h2>
<div id="chart">Loading invoices…</div>
<script type="module">
const chart=document.querySelector("#chart")
try {
 const r=await fetch("/usage"), data=await r.json()
 if(!r.ok) throw Error()
 chart.innerHTML=data.svg
 chart.append(data.value.map(row=>row.day+" · $"+(row.amountCents/100).toFixed(2)).join(" / "))
} catch { chart.textContent="Revenue unavailable" }
</script>
${
  operator
    ? `<p>Try a pricing view and an order. The private explorer shows committed events.</p>
<button id="grant">Allow analytics</button><button id="view">View pricing</button><button id="pay">Pay $24</button><button id="stop">Withdraw</button>
<p id="status"></p><a href="/_product/console">Open event explorer →</a>
<script type="module">
import "/_product/waymark.js";
const sdk=window.waymark, status=document.querySelector("#status");
async function permission(permission){
 if(permission==="withdraw")sdk.withdraw();
 const {revision}=await (await fetch("/_product/session")).json();
 const r=await fetch("/_product/consent",{method:"POST",body:JSON.stringify({revision,permission})});
 status.textContent=r.ok?"Consent updated":"Consent change failed";
 await sdk.connect()
}
document.querySelector("#grant").onclick=()=>permission("grant");
document.querySelector("#stop").onclick=()=>permission("withdraw");
document.querySelector("#view").onclick=async()=>{await sdk.connect();await sdk.capture("pricing_viewed",{plan:"pro"});status.textContent="Check the explorer for the pricing view."};
document.querySelector("#pay").onclick=async()=>{status.textContent=(await fetch("/pay",{method:"POST"})).ok?"Order accepted":"Allow analytics first"};
</script>`
    : ""
}`;
