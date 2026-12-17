// Reads the same traits three ways from objects placed around the world, which
// stand in for a flags Worker that runs near each client.
import { DurableObject } from "cloudflare:workers"

interface Env {
  TOKEN: string
  DB: D1Database
  RUNNER: DurableObjectNamespace<Runner>
  SHARD: DurableObjectNamespace<Shard>
  PERSON: DurableObjectNamespace<Person>
}
const SHARDS = 16
const traits = JSON.stringify({ plan: "pro", country: "US", role: "member", seats: 12, joined: 1_790_000_000 })
const shardOf = (id: string) => {
  let hash = 0
  for (const c of id) hash = (hash * 31 + c.charCodeAt(0)) | 0
  return "shard-" + (Math.abs(hash) % SHARDS)
}

// Many people in one object.
export class Shard extends DurableObject {
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never)
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS traits(id TEXT PRIMARY KEY, json TEXT NOT NULL) WITHOUT ROWID")
  }
  put(ids: string[]) {
    for (const id of ids) this.ctx.storage.sql.exec("INSERT OR REPLACE INTO traits VALUES (?, ?)", id, traits)
  }
  get(id: string) {
    return this.ctx.storage.sql.exec<{ json: string }>("SELECT json FROM traits WHERE id = ?", id).toArray()[0]?.json
  }
}
// One person in one object.
export class Person extends DurableObject {
  put() {
    this.ctx.storage.kv.put("traits", traits)
  }
  get() {
    return this.ctx.storage.kv.get<string>("traits")
  }
}

const select = "SELECT json FROM traits WHERE project = 'p' AND id = ?"
type Kind = "replica" | "replica miss" | "primary" | "shard" | "shard miss" | "person" | "person miss"
export class Runner extends DurableObject<Env> {
  async where() {
    const text = await (await fetch("https://www.cloudflare.com/cdn-cgi/trace")).text()
    return /colo=(\w+)/.exec(text)?.[1] ?? "?"
  }
  async #read(kind: Kind, id: string) {
    const { DB, SHARD, PERSON } = this.env
    if (kind === "shard" || kind === "shard miss") return { found: !!(await SHARD.getByName(shardOf(id)).get(id)) }
    if (kind === "person" || kind === "person miss") return { found: !!(await PERSON.getByName(id).get()) }
    const db = kind === "primary" ? DB : DB.withSession("first-unconstrained")
    const { results, meta } = await db.prepare(select).bind(id).run()
    return { found: results.length > 0, region: meta.served_by_region, primary: meta.served_by_primary, sql: meta.duration }
  }
  async reads(kinds: Kind[], ids: Record<string, string[]>) {
    const out: unknown[] = []
    const n = Math.max(...Object.values(ids).map((list) => list.length))
    for (let i = 0; i < n; i++)
      for (const kind of kinds) {
        const id = ids[kind][i]
        if (!id) continue
        const start = performance.now()
        try {
          out.push({ kind, i, ...(await this.#read(kind, id)), ms: performance.now() - start })
        } catch (error) {
          out.push({ kind, i, error: String(error).slice(0, 200) })
        }
      }
    return out
  }
  // When does a copy near here show a value the primary has accepted?
  async sees(id: string, want: string) {
    const start = Date.now()
    while (Date.now() - start < 60_000) {
      const { results } = await this.env.DB.withSession("first-unconstrained").prepare(select).bind(id).run<{ json: string }>()
      if (results[0]?.json === want) return Date.now()
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    return 0
  }
}

const upsert = "INSERT INTO traits VALUES ('p', ?, ?) ON CONFLICT(project, id) DO UPDATE SET json = excluded.json"
const regions = ["wnam", "enam", "weur", "apac", "oc", "sam"] as const
async function run(request: Request, env: Env) {
  const input = (await request.json()) as any
  const runner = (region: DurableObjectLocationHint) =>
    env.RUNNER.getByName("runner-" + region, { locationHint: region })
  switch (input.op) {
    case "where":
      return {
        here: request.cf?.colo,
        ...Object.fromEntries(await Promise.all(regions.map(async (r) => [r, await runner(r).where()]))),
      }
    case "fill": {
      // Filler, so the table is not trivially small.
      const rows = Array.from({ length: input.count }, (_, i) => ["fill-" + (input.from + i), traits])
      await env.DB.prepare("INSERT OR REPLACE INTO traits SELECT 'p', value ->> 0, value ->> 1 FROM json_each(?)")
        .bind(JSON.stringify(rows))
        .run()
      return {}
    }
    case "people": {
      const ids = input.ids as string[]
      await env.DB.batch(ids.map((id) => env.DB.prepare(upsert).bind(id, traits)))
      const shards = Map.groupBy(ids, shardOf)
      for (const [name, list] of shards) await env.SHARD.getByName(name).put(list)
      for (let i = 0; i < ids.length; i += 5) await Promise.all(ids.slice(i, i + 5).map((id) => env.PERSON.getByName(id).put()))
      return {}
    }
    case "reads":
      return runner(input.region).reads(input.kinds, input.ids)
    case "lag": {
      const want = JSON.stringify({ round: input.round })
      await env.DB.prepare(upsert).bind(input.id, "{}").run()
      await new Promise((resolve) => setTimeout(resolve, 1_500))
      const waiting = Promise.all(regions.map(async (r) => [r, await runner(r).sees(input.id, want)] as const))
      await new Promise((resolve) => setTimeout(resolve, 500))
      const start = Date.now()
      await env.DB.prepare(upsert).bind(input.id, want).run()
      const done = Date.now()
      return { write: done - start, lag: Object.fromEntries((await waiting).map(([r, at]) => [r, at && at - done])) }
    }
    case "writes": {
      const ms: number[] = []
      let failed = 0
      let error = ""
      let next = 0
      // A profile as large as a real one, different on every pass.
      const value = input.bytes
        ? JSON.stringify(Object.fromEntries(Array.from({ length: Math.ceil(input.bytes / 48) }, (_, i) => ["trait_" + i, crypto.randomUUID()])))
        : traits
      await Promise.all(
        Array.from({ length: 6 }, async () => {
          while (next < input.count) {
            const id = `${input.prefix}-${next++}`
            const start = performance.now()
            try {
              await env.DB.prepare(upsert).bind(id, value).run()
              ms.push(performance.now() - start)
            } catch (e) {
              failed++
              error = String(e).slice(0, 200)
            }
          }
        }),
      )
      return { ms, failed, error, bytes: value.length }
    }
  }
}
export default {
  async fetch(request, env) {
    if (request.headers.get("authorization") !== "Bearer " + env.TOKEN) return new Response(null, { status: 403 })
    try {
      return Response.json(await run(request, env))
    } catch (error) {
      return Response.json({ error: String(error) }, { status: 500 })
    }
  },
} satisfies ExportedHandler<Env>
