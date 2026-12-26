import { QueryCache, type QueryScope } from "./Cloudflare/QueryCache.ts"
import { canIncrement, validateKeyedModel, type Dataset } from "./internal/keyed.ts"
import { identifier, sqlPlan } from "./internal/studioSql.ts"
export { QueryCache, type QueryScope, canIncrement, validateKeyedModel }
export { resolve as resolveDashboardVariables } from "./internal/dashboard.ts"

export type StripeEvent<T> = { id: string; type: string; created: number; data: { object: T } }
export type Change<T> =
  { id: string; version: number; deleted: true } | { id: string; version: number; deleted: false; value: T }
export type StripeState<T> = { deliveries: Set<string>; rows: Map<string, Change<T>> }
export const WarehouseSource = {
  /** Accept verified Stripe webhook events. Persist both maps together in the host transaction. */
  fromStripe<T extends { id: string; deleted?: boolean }>(
    options: {
      state?: StripeState<T>
      version?: (event: StripeEvent<T>) => number
      reconcile?: () => AsyncIterable<StripeEvent<T>>
    } = {},
  ) {
    const state = options.state ?? { deliveries: new Set<string>(), rows: new Map<string, Change<T>>() }
    const ingest = (event: StripeEvent<T>) => {
      const object = event.data.object
      const version = options.version?.(event) ?? event.created
      if (
        typeof event.id !== "string" ||
        !event.id ||
        typeof object.id !== "string" ||
        !object.id ||
        !Number.isSafeInteger(version) ||
        version < 0
      )
        throw Error("Invalid Stripe event")
      if (state.deliveries.has(event.id)) return "duplicate"
      const prior = state.rows.get(object.id)
      const deleted = object.deleted === true || event.type.endsWith(".deleted")
      const stale =
        prior && (prior.version > version || (prior.version === version && (prior.deleted || !deleted)))
      if (!stale)
        state.rows.set(
          object.id,
          deleted
            ? { id: object.id, version, deleted: true }
            : { id: object.id, version, deleted: false, value: structuredClone(object) },
        )
      state.deliveries.add(event.id)
      return stale ? "stale" : "applied"
    }
    return {
      kind: "stripe" as const,
      key: "id",
      state,
      ingest,
      async reconcile() {
        if (!options.reconcile) throw Error("No reconciliation source")
        for await (const event of options.reconcile()) ingest(event)
      },
    }
  },
  /** The change table must have an indexed, unique increasing integer cursor including deletes. */
  fromD1<T extends Record<string, unknown>>(config: {
    db: { prepare(sql: string): { bind(...args: number[]): { all<Row>(): Promise<{ results: Row[] }> } } }
    table: string
    key: string
    cursor: string
    tombstone: string
    pageSize?: number
  }) {
    const { table, key, cursor, tombstone, pageSize = 500 } = config
    for (const name of [table, key, cursor, tombstone]) identifier(name)
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 1000) throw Error("Invalid page size")
    return {
      kind: "d1" as const,
      key,
      async pull(after = -1) {
        if (!Number.isSafeInteger(after)) throw Error("Invalid cursor")
        const { results } = await config.db
          .prepare(`SELECT * FROM "${table}" WHERE "${cursor}">? ORDER BY "${cursor}" LIMIT ?`)
          .bind(after, pageSize + 1)
          .all<T>()
        let last = after
        const changes = results.slice(0, pageSize).map((row): Change<T> => {
          const version = row[cursor],
            id = row[key]
          if (
            typeof version !== "number" ||
            !Number.isSafeInteger(version) ||
            version <= last ||
            typeof id !== "string" ||
            !id ||
            ![0, 1].includes(row[tombstone] as number)
          )
            throw Error("Invalid change row")
          last = version
          return row[tombstone] ? { id, version, deleted: true } : { id, version, deleted: false, value: row }
        })
        return { changes, cursor: last, hasMore: results.length > pageSize }
      },
    }
  },
}

export const WarehouseModel = {
  define<const D extends Record<string, Dataset>>(datasets: D) {
    const order: string[] = [],
      visiting = new Set<string>(),
      done = new Set<string>()
    function visit(name: string) {
      identifier(name)
      if (done.has(name)) return
      if (visiting.has(name)) throw Error("Cyclic model: " + name)
      if (!Object.hasOwn(datasets, name)) throw Error("Missing input: " + name)
      visiting.add(name)
      const source = datasets[name]
      identifier(source.key)
      if (source.kind === "model") {
        if (!source.inputs.length || new Set(source.inputs).size !== source.inputs.length)
          throw Error("Invalid model inputs")
        source.inputs.forEach(visit)
        sqlPlan(source.sql, {})
        validateKeyedModel(source, { datasets })
      }
      visiting.delete(name)
      done.add(name)
      order.push(name)
    }
    Object.keys(datasets).forEach(visit)
    return { datasets, order, canIncrement }
  },
}

export type Codec<A> = { parse: (raw: unknown) => A }
export type Coverage = Record<string, "complete" | "failed">
export type Answer<T> =
  { status: "ok"; value: T; dataAt: number } | { status: "unavailable"; reason: "stale" | "incomplete" }
type Calendar<I> =
  | { requireComplete: true; calendar: (input: I) => { from: string; through: string } }
  | { requireComplete?: false }
function complete(range: { from: string; through: string }, coverage?: Coverage) {
  const parse = (day: string) => {
    const value = Date.parse(day)
    if (!Number.isFinite(value) || new Date(value).toISOString().slice(0, 10) !== day)
      throw Error("Invalid calendar")
    return value
  }
  const first = parse(range.from),
    last = parse(range.through)
  if (first > last || !coverage) return false
  for (let day = first; day <= last; day += 86400000)
    if (coverage[new Date(day).toISOString().slice(0, 10)] !== "complete") return false
  return true
}
export const AnalyticsEndpoint = {
  define<S, I, O>(
    config: Calendar<I> & {
      name: string
      input: Codec<I>
      output: Codec<O>
      cache: QueryCache
      maxAgeMs: number
      now?: () => number
      authorize: (session: S, input: I) => QueryScope | false | Promise<QueryScope | false>
      query: (input: I, scope: QueryScope) => Promise<{ value: unknown; dataAt: number; coverage?: Coverage }>
    },
  ) {
    const now = config.now ?? Date.now
    return {
      async read(session: S, raw: unknown, force = false): Promise<Answer<O>> {
        const input = config.input.parse(raw)
        const scope = await config.authorize(session, input)
        if (!scope) throw Error("Forbidden")
        const range = config.requireComplete ? config.calendar(input) : undefined
        const key = JSON.stringify([config.name, input, range, config.maxAgeMs])
        const fresh = (at: number) => Number.isFinite(at) && at <= now() && now() - at <= config.maxAgeMs
        const result = await config.cache.query(
          scope,
          key,
          config.maxAgeMs,
          async () => {
            const data = await config.query(input, scope)
            if (range && !complete(range, data.coverage))
              return { status: "unavailable", reason: "incomplete" } as const
            if (!fresh(data.dataAt)) return { status: "unavailable", reason: "stale" } as const
            return { status: "ok", value: config.output.parse(data.value), dataAt: data.dataAt } as const
          },
          force,
          now,
          (result) => (result.status === "ok" ? result.dataAt + config.maxAgeMs : 0),
        )
        if (result.status === "ok" && !fresh(result.dataAt)) return { status: "unavailable", reason: "stale" }
        return result
      },
    }
  },
}

export type Viewer = {
  tenant: string
  boardRevision: string | number
  variables: Record<string, string | number | boolean>
}
export const DashboardEmbed = {
  define<T>(config: {
    key: CryptoKey
    epoch: (tenant: string) => number | Promise<number>
    now?: () => number
    read: (viewer: Viewer) => Promise<T>
  }) {
    const now = config.now ?? Date.now
    const bytes = new TextEncoder()
    const message = (v: Viewer, expiry: number, epoch: number) => {
      if (
        !v.tenant ||
        !(typeof v.boardRevision === "string"
          ? v.boardRevision.length
          : Number.isSafeInteger(v.boardRevision)) ||
        !Number.isSafeInteger(epoch) ||
        !Number.isSafeInteger(expiry) ||
        expiry <= now() ||
        expiry > now() + 900000 ||
        Object.values(v.variables).some(
          (x) => typeof x !== "boolean" && typeof x !== "string" && !Number.isFinite(x),
        )
      )
        throw Error("Forbidden")
      return bytes.encode(
        JSON.stringify([
          "viewer-v1",
          v.tenant,
          v.boardRevision,
          Object.entries(v.variables).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
          expiry,
          epoch,
        ]),
      )
    }
    return {
      async issue(viewer: Viewer, expiry: number) {
        const locked = structuredClone(viewer)
        const data = message(locked, expiry, await config.epoch(locked.tenant))
        const signature = await crypto.subtle.sign("HMAC", config.key, data)
        return { expiry, signature: btoa(String.fromCharCode(...new Uint8Array(signature))) }
      },
      async read(grant: { expiry: number; signature: string }, viewer: Viewer) {
        const locked = structuredClone(viewer)
        const epoch = await config.epoch(locked.tenant)
        const data = message(locked, grant.expiry, epoch)
        if (
          !(await crypto.subtle.verify(
            "HMAC",
            config.key,
            Uint8Array.from(atob(grant.signature), (c) => c.charCodeAt(0)),
            data,
          )) ||
          epoch !== (await config.epoch(locked.tenant)) ||
          grant.expiry <= now()
        )
          throw Error("Forbidden")
        return config.read(locked)
      },
    }
  },
}
