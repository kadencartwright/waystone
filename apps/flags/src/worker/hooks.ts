import { cancel } from "./body.js"
import * as Effect from "effect/Effect"
import { dbCall, fault, json, mac, readBody, type Env } from "./common.js"
import { auditStatement, requireAdmin, type Actor } from "./governance.js"

export const hookStatement = (db: D1Database, name: string, version: number) =>
  db
    .prepare(
      "INSERT INTO deliveries(env,version,hook,due) SELECT env,?,id,unixepoch() FROM hooks WHERE env=?",
    )
    .bind(version, name)

const signingKey = (env: Env, name: string, id: string) =>
  "whsec_" + mac(env.UNIT_SECRET, ["hook-v1", name, id])

function permitted(env: Env, raw: string) {
  try {
    const url = new URL(raw)
    const hosts = env.WEBHOOK_HOSTS?.split(",").map((h) => h.trim().toLowerCase())
    return (
      url.protocol === "https:" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.hash &&
      hosts?.includes(url.hostname) &&
      raw.length <= 2048 &&
      !url.search
    )
  } catch {
    return false
  }
}

export const hooks = (request: Request, env: Env, name: string, actor: Actor, param?: string) =>
  Effect.gen(function* () {
    yield* requireAdmin(actor)
    const db = env.DB
    const hosts =
      env.WEBHOOK_HOSTS?.split(",")
        .map((h) => h.trim())
        .filter(Boolean) ?? []
    if (request.method === "GET" && !param) {
      const current = yield* dbCall(() =>
        db.prepare("SELECT url FROM hooks WHERE env=?").bind(name).first<{ url: string }>(),
      )
      const { results } = yield* dbCall(() =>
        db
          .prepare(
            "SELECT version,attempt,due,status FROM deliveries WHERE env=? ORDER BY version DESC LIMIT 30",
          )
          .bind(name)
          .all(),
      )
      return json({ url: current?.url ?? "", hosts, deliveries: results })
    }
    if (request.method !== "PUT") return yield* fault(404, "Not found")
    const body = yield* readBody(request)
    if (param) {
      if (!/^[1-9]\d{0,14}$/.test(param) || body.retry !== true)
        return yield* fault(400, "Expected a delivery version and retry")
      const [result] = yield* dbCall(() =>
        db.batch([
          db
            .prepare(
              "UPDATE deliveries SET due=unixepoch(), attempt=0,status=NULL WHERE env=? AND version=? AND due IS NULL AND status NOT BETWEEN 200 AND 299 AND hook=(SELECT id FROM hooks WHERE env=?)",
            )
            .bind(name, Number(param), name),
          auditStatement(db, name, actor, "hook.retry", param),
        ]),
      )
      if (!result.meta.changes)
        return yield* fault(409, "Only failed deliveries to the current endpoint can be retried")
      return json({ queued: true })
    }
    const url = body.url
    if (typeof url !== "string" || (url && !permitted(env, url)))
      return yield* fault(
        400,
        "Use a plain HTTPS URL on a deployment-approved host without credentials, query or fragment.",
      )
    const id = crypto.randomUUID()
    yield* dbCall(() =>
      db.batch([
        db.prepare("DELETE FROM hooks WHERE env=?").bind(name),
        db.prepare("UPDATE deliveries SET due=NULL,status=-1 WHERE env=? AND due IS NOT NULL").bind(name),
        ...(url ? [db.prepare("INSERT INTO hooks(env,id,url) VALUES(?,?,?)").bind(name, id, url)] : []),
        auditStatement(
          db,
          name,
          actor,
          url ? "hook.configure" : "hook.remove",
          url ? new URL(url).host : "disabled",
        ),
      ]),
    )
    return json({ url, ...(url && { secret: signingKey(env, name, id) }) })
  })

type Job = { env: string; version: number; hook: string; attempt: number; url: string; created_at: string }
const utf8 = new TextEncoder()
export const signature = Effect.fn("Hooks.signature")(function* (secret: string, input: string) {
  const failed = () => fault(503, "Unable to sign delivery")
  const key = yield* Effect.tryPromise({
    try: () =>
      crypto.subtle.importKey("raw", utf8.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]),
    catch: failed,
  })
  const bytes = yield* Effect.tryPromise({
    try: () => crypto.subtle.sign("HMAC", key, utf8.encode(input)),
    catch: failed,
  })
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("")
})

// Redirects must never forward a signature or payload to another destination.
export const sendNotification = (
  url: string,
  body: string,
  headers: Record<string, string>,
  send: typeof fetch = fetch,
) =>
  Effect.tryPromise({
    try: (signal) =>
      send(url, {
        method: "POST",
        redirect: "manual",
        signal,
        body,
        headers: { "Content-Type": "application/json", ...headers },
      }),
    catch: () => fault(503, "Delivery failed"),
  }).pipe(
    Effect.tap((response) => (response.body ? cancel(response.body) : Effect.void)),
    Effect.map((response) => response.status),
    Effect.timeout("4 seconds"),
    Effect.catch(() => Effect.succeed(0)),
  )

// Claim with an expiring lease so simultaneous cron invocations cannot double-send a job.
export const drainHooks = Effect.fn("Hooks.drain")(function* (env: Env, send: typeof fetch = fetch) {
  const db = env.DB
  const { results } = yield* dbCall(() =>
    db
      .prepare(
        `SELECT d.env,d.version,d.hook,d.attempt,h.url,r.created_at
    FROM deliveries d JOIN hooks h ON h.env=d.env AND h.id=d.hook
    JOIN releases r ON r.env=d.env AND r.version=d.version
    WHERE d.due<=unixepoch() ORDER BY d.due LIMIT 12`,
      )
      .all<Job>(),
  )
  for (const job of results) {
    const { env: name, version, hook, attempt, url } = job
    const lease = yield* dbCall(() =>
      db
        .prepare(
          "UPDATE deliveries SET due=unixepoch()+120,attempt=attempt+1 WHERE env=? AND version=? AND hook=? AND attempt=? AND due<=unixepoch()",
        )
        .bind(name, version, hook, attempt)
        .run(),
    )
    if (!lease.meta.changes) continue
    const id = name + "-" + version
    const body = JSON.stringify({
      id,
      type: "release.published",
      environment: name,
      version,
      createdAt: job.created_at,
    })
    const time = String(Math.floor(Date.now() / 1000))
    const mac = yield* signature(signingKey(env, name, hook), time + "." + body)
    const status = permitted(env, url)
      ? yield* sendNotification(
          url,
          body,
          {
            "Flagstone-Id": id,
            "Flagstone-Timestamp": time,
            "Flagstone-Signature": "v1=" + mac,
          },
          send,
        )
      : 0
    const retry = !(status >= 200 && status < 300) && attempt < 5
    yield* dbCall(() =>
      db
        .prepare(
          "UPDATE deliveries SET status=?, due=unixepoch()+? WHERE env=? AND version=? AND hook=? AND attempt=? AND due IS NOT NULL",
        )
        .bind(status, retry ? 60 * 2 ** attempt : null, name, version, hook, attempt + 1)
        .run(),
    )
  }
})
