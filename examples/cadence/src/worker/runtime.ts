import { BasinProviderLocal } from "@alchemy.run/cloudflare/Basin/Local";
import { statement } from "@alchemy.run/cloudflare/D1/AppendOutbox";
import { Vault, VaultTest } from "@alchemy.run/domain/Vault";
import { Sealed } from "@alchemy.run/domain";
import { Effect, Schema } from "effect";
import { schemas, Subject, type ErasureStage } from "@waystone/alchemy-product";
import { scopeKey } from "@waystone/alchemy-product/Contracts";
import { localDatabase } from "@waystone/alchemy-product/Local";
import { ProductCoordinator } from "@waystone/alchemy-product/Cloudflare/ProductCoordinator";
import { mount } from "@waystone/alchemy-product/Cloudflare/Mount";
import { DashboardEmbedView } from "@waystone/alchemy-product/Charts";
import {
  activation,
  events,
  SubscriptionActivated,
  OwnerVerified,
} from "../catalog/events.ts";
import { audiences } from "../catalog/audiences.ts";
import { initial } from "../catalog/flags.ts";
import { episodes, series, workload } from "../catalog/content.ts";
import { explore, csv } from "../analytics/explorer.ts";
import { conversion, scorecard } from "../analytics/studio.ts";
import { creator, snapshot } from "../analytics/creator.ts";
import { hosted } from "./mcp.ts";

const personas = ["Anonymous", "Free", "Pro", "Org Owner"];
const scope = { project: "cadence", tenant: "cadence" };
const headers = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
};
const json = (body: unknown, status = 200) =>
  Response.json(body, { status, headers });
const error = (message: string, status = 400) =>
  json({ error: message }, status);
export async function createRuntime(now = Date.now) {
  const asOf = now(),
    rows = workload(asOf),
    data = snapshot(rows, asOf),
    reports = await creator(data, now);
  const flags = structuredClone(initial),
    settings = { ...scope, flags, audiences, events };
  const funnel = conversion(rows, asOf),
    scores = scorecard(rows, flags, now),
    mcp = hosted(funnel.points);
  const db = localDatabase(),
    lake = BasinProviderLocal({ schemas, now });
  const app = ProductCoordinator(
    db,
    scope,
    lake,
    { arm: async () => {}, wake: async () => {} },
    "repairSweep",
    now,
    undefined,
    settings,
  );
  const vault = await Effect.runPromise(Vault.pipe(Effect.provide(VaultTest)));
  const field = Sealed(Schema.String);
  const seal = (id: string) =>
    Effect.runPromise(vault.seal(field, id, id + "@example.test"));
  const sealed = new Map<string, Awaited<ReturnType<typeof seal>>>();
  const stages = new Map<string, ErasureStage>();
  async function subscribe(listener: string) {
    const event = new SubscriptionActivated({
      listener,
      id: crypto.randomUUID(),
      plan: "Pro",
      email: "",
      paymentSecret: "",
    });
    await app.capture(activation(event, now()));
    await app.drain();
  }
  for (const subject of personas) {
    sealed.set(subject, await seal(subject));
    await app.permission(subject, 0, "grant");
    if (subject === "Pro" || subject === "Org Owner") await subscribe(subject);
    if (subject === "Org Owner")
      await app.capture({
        subject,
        source: "server",
        name: OwnerVerified.name,
        uuid: crypto.randomUUID(),
        at: now(),
        properties: OwnerVerified.parse({ organization: "studio" }),
      });
  }
  await app.drain();
  async function erase(subject: string) {
    return Subject.erase(subject, {
      load: async (id) => stages.get(id),
      checkpoint: async (id, stage) => {
        stages.set(id, stage);
      },
      block: async (id) => {
        const c = await app.consent(id);
        if (c?.permission !== "erase")
          await app.permission(id, Number(c?.revision ?? 0), "erase");
        await app.drain();
      },
      purge: async (id) => {
        await db.batch(
          ["profiles", "audience_members", "audience_hits"].map((table) =>
            statement("DELETE FROM " + table + " WHERE subject=?", id),
          ),
        );
        scores.erase(id);
      },
      shred: Subject.vault(vault, Effect.runPromise),
    });
  }
  async function ops(subject: string) {
    const [members] = await db.batch([
      statement(
        "SELECT ref FROM audience_members WHERE env=? AND subject=? AND expires_at>? ORDER BY ref",
        scopeKey(scope),
        subject,
        now(),
      ),
    ]);
    return {
      rows: Number((await lake.head("events_v1")) ?? 0),
      writes: db.writes,
      cohorts: members.map((r) => String(r.ref)),
      stage: stages.get(subject) ?? "active",
      shredded:
        (await Effect.runPromise(vault.open(field, sealed.get(subject)!)))
          ._tag === "None",
      ...(await app.evaluate(subject, { persona: subject })),
    };
  }
  async function route(req: Request) {
    const url = new URL(req.url),
      p = url.pathname,
      q = url.searchParams,
      post = req.method === "POST";
    if (req.headers.has("origin") && req.headers.get("origin") !== url.origin)
      return error("Cross-origin request", 403);
    const index = Number(
      req.headers.get("cookie")?.match(/(?:^|; *)cadence=(\d+)/)?.[1] ?? 1,
    );
    const subject = personas[index] ?? "Free";
    const session = {
      subject,
      operator: true,
      attributes: { persona: subject },
    };
    if (p === "/_product/mcp") {
      // AnalyticsMcp accepts originless service calls. Validate the browser origin
      // against the local host before forwarding the request to its internal router.
      if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
        return error("Local MCP only", 403);
      const internal = new Headers(req.headers);
      internal.delete("origin");
      return mcp.handler(new Request(req, { headers: internal }));
    }
    if (p === "/_product/explorer.js") return asset("_product/explorer.js");
    if (p.startsWith("/_product/")) {
      if (p === "/_product/consent" && post && stages.has(subject))
        return error("Erasure is terminal", 409);
      const event = p === "/_product/e" && post ? req.clone() : undefined;
      const response = await mount(settings, app, req, session);
      if (response.ok && event) {
        const body = (await event.json()) as {
          name: string;
          properties: { variant?: string };
          uuid: string;
        };
        if (
          body.name === "SharePromptRendered" ||
          body.name === "ShareLinkCreated"
        ) {
          const d = (await app.evaluate(subject, session.attributes)).decisions
            .share_prompt_variant;
          scores.observe(
            subject,
            body.name,
            now(),
            d,
            body.properties.variant,
            body.uuid,
          );
        }
      }
      if (response.ok && p === "/_product/consent") await app.drain();
      return response;
    }
    if (p.startsWith("/embed/")) {
      const s = series.find((t) => "/embed/" + encodeURIComponent(t) === p);
      if (!s) return error("Invalid series", 403);
      const report = await reports
        .embed(s, {
          expiry: Number(q.get("expiry")),
          signature: q.get("signature") ?? "",
        })
        .catch(() => null);
      if (!report) return error("Invalid or expired grant", 403);
      if (report.status !== "ok") return json(report, 503);
      return new Response(
        '<!doctype html><meta charset="utf-8"><title>Cadence creator report</title><style>body{font:18px system-ui;margin:6vw;color:#20392e}svg{width:100%}</style><h1>' +
          s +
          "</h1>Last seven complete days · America/Chicago" +
          DashboardEmbedView([
            {
              kind: "trend",
              title: "Daily unique listeners",
              data: report.value,
            },
          ]),
        {
          headers: {
            ...headers,
            "content-type": "text/html;charset=utf-8",
            "content-security-policy":
              "default-src 'none'; style-src 'unsafe-inline'",
          },
        },
      );
    }
    if (!post) {
      if (req.method !== "GET" && req.method !== "HEAD")
        return error("Method not allowed", 405);
      if (p === "/api/bootstrap")
        return json({
          subject,
          personas,
          consent: await app.consent(subject),
          episodes,
          listeners: 120,
          events: rows.length,
        });
      if (p === "/api/episodes") return json(episodes);
      if (p === "/api/ops") return json(await ops(subject));
      if (p === "/api/recent") return json(await app.recent());
      if (p === "/api/studio") return json({ funnel, ...scores.report() });
      if (p === "/api/explorer" || p === "/api/explorer.csv") {
        const result = explore(rows, q, asOf);
        return p.endsWith(".csv")
          ? new Response(csv(result), {
              headers: {
                ...headers,
                "content-type": "text/csv;charset=utf-8",
                "content-disposition": "attachment; filename=cadence.csv",
              },
            })
          : json(result);
      }
      if (p.startsWith("/assets/") && /^\/assets\/[\w.-]+$/.test(p))
        return asset(p.slice(1));
      if (p === "/" || p === "/index.html") return asset("index.html");
      return error("Not found", 404);
    }
    const body = (req.body ? await req.json().catch(() => null) : {}) as Record<
      string,
      unknown
    >;
    if (!body || typeof body !== "object" || Array.isArray(body))
      return error("Invalid input");
    const s = series.find((t) => t === (body.series ?? series[0]));
    switch (p) {
      case "/api/persona": {
        const id = personas.indexOf(String(body.persona));
        if (id < 0) return error("Unknown listener");
        const response = json({ subject: personas[id] });
        response.headers.set(
          "Set-Cookie",
          "cadence=" + id + "; Path=/; HttpOnly; SameSite=Strict",
        );
        return response;
      }
      case "/api/subscription":
        if ((await app.consent(subject))?.permission !== "grant")
          return error("Grant consent first", 403);
        await subscribe(subject);
        return json(await ops(subject));
      case "/api/review/propose":
        if (body.author !== undefined && body.author !== "editor")
          return error("Use the local editor identity", 403);
        return (await scores.propose("editor", String(body.winner ?? "test")))
          ? json(scores.report())
          : error("Cannot propose", 409);
      case "/api/review/approve":
        return scores.approve(
          body.reviewer === "reviewer" ? "reviewer" : "editor",
          Number(body.revision),
          String(body.id),
        )
          ? json(scores.report())
          : error("Independent review and current evidence required", 409);
      case "/api/embed/grant": {
        if (!s) return error("Unknown series");
        const grant = await reports.issue(s);
        return json({
          url:
            "/embed/" +
            encodeURIComponent(s) +
            "?" +
            new URLSearchParams({
              expiry: String(grant.expiry),
              signature: grant.signature,
            }),
        });
      }
      case "/api/embed/revoke":
        if (!s) return error("Unknown series");
        reports.revoke(s);
        return json({ revoked: true });
      case "/api/digest":
      case "/api/alert":
        if (!s) return error("Unknown series");
        return reports.tick(s, p === "/api/digest" ? "digest" : "alert").then(
          (status) => json({ status }),
          () => error("Incomplete report", 503),
        );
      case "/api/erase":
        return json({ stage: await erase(subject) });
      case "/api/simulate": {
        if ((await app.consent(subject))?.permission !== "grant")
          return error("Grant consent first", 403);
        const before = await ops(subject);
        for (let i = 0; i < 100; i++)
          await app.capture({
            subject,
            source: "browser",
            at: now(),
            uuid: crypto.randomUUID(),
            name: "PlaybackHeartbeat",
            properties: { episode: "ep-1", seconds: i },
          });
        const after = await ops(subject);
        return json({
          rows: after.rows - before.rows,
          writes: after.writes - before.writes,
        });
      }
      default:
        return error("Not found", 404);
    }
  }
  // Serialize local mutations, including erasure checkpoints and approval fences.
  let tail = Promise.resolve();
  return {
    data,
    reports,
    app,
    lake,
    db,
    ops,
    fetch(req: Request) {
      const run = tail
        .then(() => route(req))
        .catch((e) => {
          console.error(e);
          return error("Service unavailable", 503);
        });
      tail = run.then(() => {});
      return run;
    },
    async close() {
      await tail;
      await mcp.dispose();
      db.close();
      lake.close();
    },
  };
}
async function asset(path: string) {
  const file = Bun.file(new URL("../../dist/" + path, import.meta.url));
  if (await file.exists()) return new Response(file);
  return path === "index.html"
    ? new Response(
        "<h1>Cadence</h1>Run pnpm build to load the listener studio.",
        { headers: { "content-type": "text/html" } },
      )
    : error("Asset unavailable", 404);
}
