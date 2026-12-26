// Runs inside Cloudflare next to the two Workers under test. Timings from a
// laptop are mostly the laptop's network. These are not.
import { DurableObject } from "cloudflare:workers"
import type { SubtleCrypto as WorkerCrypto } from "@cloudflare/workers-types"
import { change, scopeKey } from "@waystone/alchemy-product/Contracts"
import type { Cell } from "@waystone/alchemy-product/Identity"
import { copyRow, eventRow, factRow, identityRows } from "./synthetic.ts"

type Send = { send(rows: unknown[]): Promise<void> }
interface Env {
  TOKEN: string
  FLAGS: Fetcher
  PRODUCT_DB: D1Database
  ADMIN: string
  RUNNER: DurableObjectNamespace<Runner>
  EVENTS: Send
  CHANGES: Send
}

type Ids = { project: string; ids: string[]; concurrency: number }
export type ProbeRequest =
  | { op: "where" }
  // `region` places objects as if a user far away had created them.
  | (Ids & { op: "create"; region?: DurableObjectLocationHint })
  | (Ids & { op: "read" })
  // `region` asks from there, as an application server near its users would.
  | (Ids & { op: "evaluate"; key: string; region?: DurableObjectLocationHint; fresh?: boolean })
  // Changes or erases one person and times when each region's flags notice.
  | {
      op: "reach"
      project: string
      key: string
      id: string
      change: "set" | "erase"
      regions: DurableObjectLocationHint[]
    }
  | {
      op: "rows"
      table: "events" | "copies" | "identities" | "facts" | "pending"
      project: string
      from: number
      count: number
      users: number
      now: number
      bytes: number
    }
  // Publishes what a search found, as the hourly job would.
  | { op: "repeats"; project: string; batch: number; rows: { source: string; uuid: string }[] }

const encoder = new TextEncoder()
async function allowed(request: Request, token: string) {
  const [given, wanted] = await Promise.all(
    [request.headers.get("authorization") ?? "", "Bearer " + token].map((text) =>
      crypto.subtle.digest("SHA-256", encoder.encode(text)),
    ),
  )
  return (crypto.subtle as unknown as WorkerCrypto).timingSafeEqual(given, wanted)
}

// The clock in a Worker only moves across I/O, which is what each call is.
async function timed<T>(ids: string[], concurrency: number, call: (id: string) => Promise<T>) {
  const ms: number[] = []
  let failed = 0
  let next = 0
  await Promise.all(
    Array.from({ length: Math.max(1, concurrency) }, async () => {
      while (next < ids.length) {
        const id = ids[next++]
        const start = performance.now()
        try {
          await call(id)
          ms.push(performance.now() - start)
        } catch {
          failed++
        }
      }
    }),
  )
  return { ms, failed }
}

const MAX_SEND = 4_000_000 // A stream accepts 5 MB per request.

async function write(env: Env, input: Extract<ProbeRequest, { op: "rows" }>) {
  const { table, project, from, count, users, now, bytes } = input
  const target = table === "events" || table === "copies" ? env.EVENTS : env.CHANGES
  let batch: unknown[] = []
  let size = 0
  let sent = 0
  let total = 0
  const flush = async () => {
    if (!batch.length) return
    await target.send(batch)
    sent += batch.length
    total += size
    batch = []
    size = 0
  }
  for (let n = from; n < from + count; n++) {
    const rows =
      table === "events"
        ? [eventRow(project, n, users, now, bytes)]
        : table === "copies"
          ? [copyRow(project, n, users, now, bytes)]
          : table === "identities"
            ? identityRows(project, n, now)
            : [factRow(project, n, now, table === "pending")]
    for (const original of rows) {
      const row =
        "uuid" in original
          ? {
              ...original,
              tenant_id: project,
              subject: original.distinct_id,
              wire_rev: 1,
              payload_digest: original.uuid,
            }
          : {
              ...change(
                { project, tenant: project },
                "kind" in original && original.kind === "profile" ? "profile" : "receipt",
                original.fact_id + ("kind" in original ? ":" + original.kind : ""),
                original.distinct_id,
                n + 1,
                original.occurred_at_ms,
              ),
              payload_json:
                "properties_json" in original ? original.properties_json : JSON.stringify(original),
            }

      const length = JSON.stringify(row).length + 1
      if (size + length > MAX_SEND) await flush()
      batch.push(row)
      size += length
    }
  }
  await flush()
  return { rows: sent, bytes: total }
}

async function update(env: Env, project: string, id: string, erase = false) {
  const request = async (path: string, body?: unknown, key = env.ADMIN) => {
    const response = await env.FLAGS.fetch(`https://flags.invalid/v1/${project}/${path}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    if (!response.ok) throw Error("Profile request failed")
    return response.json<{ key: string }>()
  }
  if (erase) return request("privacy", { op: "erase", id, confirmed: true })
  const { key } = await request("key")
  await request(
    "capture",
    { context: { id }, event: "$set", uuid: crypto.randomUUID(), properties: { $set: { plan: "pro" } } },
    key,
  )
  await request("exports", { op: "flush" })
}

type Check = { project: string; key: string; fresh?: boolean }
async function evaluate(env: Env, { project, key, fresh }: Check, id: string) {
  const response = await env.FLAGS.fetch(`https://flags.invalid/v1/${project}/evaluate`, {
    method: "POST",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify({ context: { id }, allowEvents: false, fresh }),
  })
  if (!response.ok) throw new Error("Evaluation failed")
  const { decisions } = (await response.json()) as { decisions: Record<string, { variant: string }> }
  return Object.values(decisions).map(({ variant }) => variant)
}
async function evaluations(env: Env, input: Check & Ids) {
  const variants: Record<string, number> = {}
  const result = await timed(input.ids, input.concurrency, async (id) => {
    for (const variant of await evaluate(env, input, id)) variants[variant] = (variants[variant] ?? 0) + 1
  })
  return { ...result, variants }
}

// Lives where its location hint says. Its calls to flags start there too.
export class Runner extends DurableObject<Env> {
  async where() {
    const response = await fetch("https://www.cloudflare.com/cdn-cgi/trace").catch(() => undefined)
    return /colo=(\w+)/.exec((await response?.text()) ?? "")?.[1] ?? "unknown"
  }
  async evaluate(input: Check & Ids) {
    return { ...(await evaluations(this.env, input)), colo: await this.where() }
  }
  // The moment flags here went from one answer to the other. It must give the
  // first one first, or a region that is behind would look fast.
  async sees(input: Check, id: string, from: string, to: string) {
    const deadline = Date.now() + 20_000
    let ready = false
    while (Date.now() < deadline) {
      const [variant] = await evaluate(this.env, input, id).catch(() => [])
      ready ||= variant === from
      if (ready && variant === to) return Date.now()
      await scheduler.wait(20)
    }
    return null
  }
}

async function run(request: Request, env: Env): Promise<unknown> {
  const input = (await request.json()) as ProbeRequest
  const runner = (region: DurableObjectLocationHint) =>
    env.RUNNER.getByName("in-" + region, { locationHint: region })
  switch (input.op) {
    case "where":
      return { colo: request.cf?.colo ?? "local" }
    case "create":
      return timed(input.ids, input.concurrency, async (id) => {
        await update(env, input.project, id)
      })
    case "read": {
      const traits: Record<string, unknown> = {}
      const result = await timed(input.ids, input.concurrency, async (id) => {
        const raw = await env.PRODUCT_DB.prepare("SELECT traits FROM profiles WHERE scope=? AND subject=?")
          .bind(scopeKey({ project: input.project, tenant: input.project }), id)
          .first<string>("traits")
        const cells: [string, Cell][] = JSON.parse(raw ?? "[]")
        traits[id] = Object.fromEntries(
          cells.filter(([, cell]) => cell.op !== "unset").map(([k, cell]) => [k, cell.value]),
        )
      })
      return { ...result, traits }
    }
    case "evaluate":
      return input.region ? runner(input.region).evaluate(input) : evaluations(env, input)
    case "reach": {
      const { project, key, id, change, regions } = input
      if (change === "erase") await update(env, project, id)
      const [from, to] = change === "set" ? ["off", "on"] : ["on", "off"]
      const seen = regions.map((region) => runner(region).sees({ project, key }, id, from, to))
      // Let every region start asking before anything changes.
      await scheduler.wait(1_500)
      const start = Date.now()
      if (change === "set") await update(env, project, id)
      else await update(env, project, id, true)
      const done = Date.now()
      const at = await Promise.all(seen)
      return {
        ms: done - start,
        after: Object.fromEntries(regions.map((region, i) => [region, at[i] && at[i] - done])),
      }
    }
    case "rows":
      return write(env, input)
    case "repeats": {
      const { project: project_id, batch, rows } = input
      for (let i = 0; i < rows.length; i += 5_000)
        await env.CHANGES.send(
          rows
            .slice(i, i + 5_000)
            .map((row) => ({
              ...change(
                { project: project_id, tenant: project_id },
                "repeat",
                JSON.stringify([row.source, row.uuid]),
                "",
                batch,
                0,
              ),
              repeat_source: row.source,
              repeat_uuid: row.uuid,
            })),
        )
      return { rows: rows.length }
    }
  }
}

export default {
  async fetch(request, env) {
    if (request.method !== "POST" || !(await allowed(request, env.TOKEN)))
      return new Response(null, { status: 403 })
    try {
      return Response.json(await run(request, env))
    } catch (error) {
      // Only holders of the trial's own secret get here.
      return Response.json({ error: String(error) }, { status: 500 })
    }
  },
} satisfies ExportedHandler<Env>
