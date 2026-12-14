import { Cause, Clock, Data, Effect } from "effect";
import { parseProjects, type Project } from "./config.ts";
import type { ErasureResponse } from "./privacy.ts";
import { read, decode } from "./decode.ts";
import { explicitMutation } from "./identity.ts";
import type { Capture, FactRow } from "@waystone/protocol/contract";
import { authenticated, decodeBridge } from "./bridge.ts";

export type Receipt = {
  accepted: number;
  duplicates: number;
  conflicts: number;
  warnings?: string[];
};
export type Rejection = { status: number; message: string };
export interface Collector {
  PROJECTS: string;
  FACTS: { send(rows: FactRow[]): Promise<void> };
  JOURNALS: {
    getByName(name: string): {
      ingest(
        events: Capture[],
        project: string,
        now: number,
        trusted: boolean,
      ): Promise<Receipt | Rejection>;
      status(): Promise<unknown>;
      resolve(id: string): Promise<unknown>;
      retry(): Promise<void>;
      consent?(
        id: string,
        allowEvents: boolean,
        revision: number,
      ): Promise<ErasureResponse>;
      erase?(id: string, op: "prepare" | "purge"): Promise<ErasureResponse>;
    };
  };
}

const routes = new Set([
  "/e",
  "/capture",
  "/batch",
  "/i/v0/e",
  "/i/v1/analytics/events",
]);
const utf8 = new TextEncoder();

class HttpError extends Data.TaggedError("HttpError")<Rejection> {}
const unavailable = () =>
  new HttpError({ status: 503, message: "Collector unavailable" });
const denied = () => new HttpError({ status: 403, message: "Forbidden" });

function cors(origin: string | null) {
  return {
    "access-control-allow-origin": origin ?? "*",
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers":
      "Authorization, Content-Type, Content-Encoding, X-API-Key, X-Project-Key, PostHog-Request-Id, PostHog-Request-Timestamp, PostHog-Sdk-Info, PostHog-Attempt",
    "access-control-expose-headers": "Retry-After",
    "access-control-max-age": "600",
    vary: "Origin",
  };
}

// The timestamp and project make signatures short-lived and project-specific.
// The body is signed as transmitted, before decompression or normalization.
function verify(
  request: Request,
  project: Project,
  now: number,
  body: Uint8Array,
) {
  return Effect.gen(function* () {
    const secret = project.adminKey;
    const signature = request.headers.get("x-waymark-signature");
    const timestamp = request.headers.get("x-waymark-timestamp");
    if (
      !secret ||
      !timestamp ||
      !/^\d{13}$/.test(timestamp) ||
      Math.abs(Number(timestamp) - now) > 300_000 ||
      !signature ||
      !/^[0-9a-f]{64}$/.test(signature)
    )
      return yield* denied();
    const prefix = utf8.encode(`waymark-v1\n${project.id}\n${timestamp}\n`);
    const data = new Uint8Array(prefix.length + body.length);
    data.set(prefix);
    data.set(body, prefix.length);
    const key = yield* Effect.tryPromise({
      try: () =>
        crypto.subtle.importKey(
          "raw",
          utf8.encode(secret),
          { name: "HMAC", hash: "SHA-256" },
          false,
          ["verify"],
        ),
      catch: denied,
    });
    const mac = Uint8Array.from(signature.match(/../g)!, (x) =>
      parseInt(x, 16),
    );
    const valid = yield* Effect.tryPromise({
      try: () => crypto.subtle.verify("HMAC", key, mac, data),
      catch: denied,
    });
    if (!valid) return yield* denied();
  });
}

function admin(
  request: Request,
  path: string,
  projects: Project[],
  env: Collector,
) {
  return Effect.gen(function* () {
    const key = request.headers.get("authorization");
    const project = projects.find(
      (p) => p.adminKey && key === "Bearer " + p.adminKey,
    );
    if (!project) return yield* Effect.fail(denied());
    const journal = env.JOURNALS.getByName(project.id);
    if (path === "/admin/status" && request.method === "GET") {
      return yield* Effect.tryPromise({
        try: () => journal.status(),
        catch: unavailable,
      });
    }
    if (path === "/admin/resolve" && request.method === "POST") {
      const id = request.headers.get("x-waymark-distinct-id");
      if (!id || id.length > 400)
        return yield* Effect.fail(
          new HttpError({ status: 400, message: "Invalid distinct ID" }),
        );
      return yield* Effect.tryPromise({
        try: () => journal.resolve(id),
        catch: unavailable,
      });
    }
    if (path === "/admin/retry" && request.method === "POST") {
      yield* Effect.tryPromise({
        try: () => journal.retry(),
        catch: unavailable,
      });
      return { scheduled: true };
    }
    return yield* Effect.fail(
      new HttpError({ status: 404, message: "Unknown endpoint" }),
    );
  });
}

function readErasure(request: Request, consent: boolean) {
  const invalid = () =>
    new HttpError({ status: 400, message: "Invalid erasure request" });
  return Effect.gen(function* () {
    if (
      !request.body ||
      request.headers.get("content-type") !== "application/json"
    )
      return yield* invalid();
    const body = yield* read(request.body).pipe(Effect.mapError(invalid));
    return yield* Effect.try({
      try: () => {
        const { id, op, allowEvents, revision } = JSON.parse(
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
            body,
          ),
        ) as {
          id: string;
          op: "prepare" | "purge";
          allowEvents: boolean;
          revision: number;
        };
        if (
          typeof id !== "string" ||
          !id ||
          id !== id.trim() ||
          id.length > 400 ||
          (consent
            ? typeof allowEvents !== "boolean" ||
              !Number.isSafeInteger(revision) ||
              revision < 1
            : op !== "prepare" && op !== "purge")
        )
          throw Error();
        return { id, op, allowEvents, revision };
      },
      catch: invalid,
    });
  });
}

function handle(request: Request, env: Collector) {
  return Effect.gen(function* () {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, "");
    const origin = request.headers.get("origin");
    const projects = yield* Effect.try({
      try: () => parseProjects(env.PROJECTS),
      catch: unavailable,
    });
    const erasure =
      /^\/internal\/([a-zA-Z0-9_-]{1,64})\/(erasure|consent)$/.exec(path);
    if (erasure) {
      const project = projects.find((p) => p.id === erasure[1]);
      if (!project || !authenticated(request, project.erasureKey))
        return yield* Effect.fail(denied());
      const input = yield* readErasure(request, erasure[2] === "consent");
      const result = yield* Effect.tryPromise({
        try: () =>
          erasure[2] === "consent"
            ? env.JOURNALS.getByName(project.id).consent!(
                input.id,
                input.allowEvents,
                input.revision,
              )
            : env.JOURNALS.getByName(project.id).erase!(input.id, input.op),
        catch: unavailable,
      });
      if ("status" in result) return yield* Effect.fail(new HttpError(result));
      return Response.json(result, {
        headers: { "cache-control": "no-store" },
      });
    }
    const internal = /^\/internal\/([a-zA-Z0-9_-]{1,64})\/(batch|facts)$/.exec(
      path,
    );
    if (internal) {
      const project = projects.find((p) => p.id === internal[1]);
      if (!project || !authenticated(request, project.bridgeKey))
        return yield* Effect.fail(denied());
      const now = yield* Clock.currentTimeMillis;
      const { facts, events } = yield* decodeBridge(
        request,
        project.id,
        internal[2] === "batch" ? "batch" : "facts",
        now,
      );
      const headers = { "cache-control": "no-store" };
      if (facts) {
        // The sending Worker owns the transactional D1 outbox and retries a
        // lost acknowledgement. Each immutable fact has its own stable ID.
        yield* Effect.tryPromise({
          try: () => env.FACTS.send(facts),
          catch: unavailable,
        });
        return Response.json({ accepted: facts.length }, { headers });
      }
      const result = yield* Effect.tryPromise({
        try: () =>
          env.JOURNALS.getByName(project.id).ingest(
            events,
            project.id,
            now,
            true,
          ),
        catch: unavailable,
      });
      if ("status" in result) return yield* Effect.fail(new HttpError(result));
      if (result.accepted + result.duplicates !== events.length)
        return yield* Effect.fail(unavailable());
      return Response.json(result, {
        status: result.conflicts ? 409 : 200,
        headers,
      });
    }
    if (path.startsWith("/admin/")) {
      const value = yield* admin(request, path, projects, env);
      return Response.json(value, { headers: { "cache-control": "no-store" } });
    }
    if (path === "/health" && request.method === "GET")
      return Response.json({ ok: true });
    if (!routes.has(path))
      return Response.json({ error: "Unknown endpoint" }, { status: 404 });
    const headers = cors(origin);
    if (request.method === "OPTIONS")
      return new Response(null, { status: 204, headers });
    if (request.method !== "POST")
      return new Response(null, {
        status: 405,
        headers: { Allow: "POST, OPTIONS" },
      });
    const now = yield* Clock.currentTimeMillis;
    const { key, events, rawBody, drops, duplicateCounts } = yield* decode(
      request,
      now,
    );
    const project = projects.find((p) => p.key === key);
    if (!project)
      return yield* Effect.fail(
        new HttpError({ status: 401, message: "Unknown project key" }),
      );
    if (origin && project.origins && !project.origins.includes(origin))
      return yield* Effect.fail(denied());
    let trusted = !project.requireSignedIdentity;
    if (
      project.requireSignedIdentity &&
      (request.headers.has("x-waymark-signature") ||
        events.some(explicitMutation))
    ) {
      yield* verify(request, project, now, rawBody);
      trusted = true;
      for (const event of events)
        event.provenance = { source: "signed", subject: "" };
    }
    const result: Receipt | Rejection = events.length
      ? yield* Effect.tryPromise({
          try: () =>
            env.JOURNALS.getByName(project.id).ingest(
              events,
              project.id,
              now,
              trusted,
            ),
          catch: unavailable,
        })
      : { accepted: 0, duplicates: 0, conflicts: 0 };
    if ("status" in result) return yield* Effect.fail(new HttpError(result));
    const { warnings, ...counts } = result;
    if (path !== "/i/v1/analytics/events")
      return Response.json({ status: 1, ...counts }, { headers });
    const conflicts = new Set(warnings);
    const results = Object.fromEntries([
      ...events.map(({ uuid }) => [
        uuid,
        {
          ...(conflicts.has(uuid)
            ? { result: "warning", details: "identity_conflict" }
            : { result: "ok" }),
          duplicates_dropped: duplicateCounts[uuid],
        },
      ]),
      ...drops.map(({ uuid, details }) => [
        uuid,
        { result: "drop", details, duplicates_dropped: duplicateCounts[uuid] },
      ]),
    ]);
    return Response.json(
      {
        request_id: request.headers.get("posthog-request-id"),
        results,
        ...counts,
      },
      { headers },
    );
  }).pipe(
    Effect.catch((error) => {
      const headers = new Headers({ "cache-control": "no-store" });
      if (routes.has(new URL(request.url).pathname.replace(/\/$/, ""))) {
        for (const [key, value] of Object.entries(
          cors(request.headers.get("origin")),
        ))
          headers.set(key, value);
      }
      if (error.status >= 500 || error.status === 429)
        headers.set("Retry-After", "5");
      return Effect.succeed(
        Response.json(
          { error: error.message },
          { status: error.status, headers },
        ),
      );
    }),
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      () =>
        Effect.succeed(
          Response.json(
            { error: "Collector unavailable" },
            { status: 503, headers: { "Retry-After": "5" } },
          ),
        ),
    ),
  );
}

export default {
  fetch(request: Request, env: Collector) {
    return Effect.runPromise(handle(request, env), { signal: request.signal });
  },
};
