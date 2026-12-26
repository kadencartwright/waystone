import * as S from "effect/Schema"
import { ProductEvent } from "@waystone/alchemy-product/Events"
import {
  AnalyticsEndpoint,
  DashboardEmbed,
  QueryCache,
  type Coverage,
} from "@waystone/alchemy-product/Warehouse"
import { DashboardDigest, InsightAlert, Transport, type Delivery } from "@waystone/alchemy-product/Delivery"

export const EpisodePlayed = ProductEvent.server("EpisodePlayed", {
  tenant: S.String,
  series: S.String,
  episode: S.String,
  listener: S.String,
  at: S.Int,
})
export const creators = ["north", "south"] as const
export type Creator = (typeof creators)[number]
export const maxAgeMs = 20 * 60_000
const day = 86_400_000
const chicago = new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Chicago" })
const label = (date: number) => new Date(date).toISOString().slice(0, 10)

// UTC here is only an ordinal for local dates. Bucket actual instants in Chicago.
export function calendar(now: number) {
  const today = Date.parse(chicago.format(now))
  const monday = today - ((new Date(today).getUTCDay() + 6) % 7) * day
  const dates = Array.from({ length: 7 }, (_, i) => label(today - (7 - i) * day))
  return { today, monday, dates }
}

type Snapshot = { plays: (typeof EpisodePlayed.schema.Type)[]; coverage: Coverage; dataAt: number }
export function fixture(now: number): Snapshot {
  const { dates } = calendar(now)
  const plays = creators.flatMap((tenant) =>
    dates.flatMap((date) => {
      // Repeating Sunday–Saturday fixture keeps overlapping weeks consistent.
      const count = [2, 4, 6, 0, 5, 7, 8][new Date(date).getUTCDay()]
      return Array.from({ length: count * (tenant === "north" ? 1 : 2) }, (_, n) =>
        EpisodePlayed.parse({
          tenant,
          series: "weekly",
          episode: "pilot",
          listener: "fan-" + n,
          at: Date.parse(date + "T18:00Z"),
        }),
      )
    }),
  )
  return { plays, coverage: Object.fromEntries(dates.map((d) => [d, "complete"])), dataAt: now }
}

const request = S.Struct({ tenant: S.String, series: S.String, today: S.Int })
const rows = S.Array(S.Struct({ label: S.String, value: S.Int }))
export async function createProduct(
  options: {
    now?: () => number
    load?: () => Promise<Snapshot>
    email?: (to: string, message: Delivery) => Promise<void>
  } = {},
) {
  const now = options.now ?? Date.now
  const cache = new QueryCache()
  const outbox = Transport.outbox()
  const accounts = new Map(
    creators.map((tenant) => [
      tenant,
      {
        epoch: 0,
        privacyRevision: 0,
        excluded: new Set<string>(),
        allowed: true,
      },
    ]),
  )
  const account = (tenant: Creator) => accounts.get(tenant)!
  const endpoint = AnalyticsEndpoint.define<Creator, typeof request.Type, typeof rows.Type>({
    name: "daily-listeners",
    cache,
    now,
    maxAgeMs,
    input: { parse: S.decodeUnknownSync(request) },
    output: { parse: S.decodeUnknownSync(rows) },
    authorize(session: Creator, input) {
      if (session !== input.tenant || input.series !== "weekly") return false
      return {
        tenant: session,
        authScope: "listeners",
        revision: 1,
        dataCutoff: input.today,
        privacyRevision: account(session).privacyRevision,
      }
    },
    requireComplete: true,
    calendar: ({ today }) => ({ from: label(today - 7 * day), through: label(today - day) }),
    async query({ today, series }, { tenant }) {
      const { plays, coverage, dataAt } = options.load ? await options.load() : fixture(now())
      const buckets = new Map<string, Set<string>>()
      for (const play of plays) {
        if (
          play.tenant !== tenant ||
          play.series !== series ||
          account(tenant as Creator).excluded.has(play.listener)
        )
          continue
        const date = chicago.format(play.at)
        if (!buckets.has(date)) buckets.set(date, new Set())
        buckets.get(date)!.add(play.listener)
      }
      const value = Array.from({ length: 7 }, (_, i) => {
        const date = label(today - (7 - i) * day)
        return { label: date, value: buckets.get(date)?.size ?? 0 }
      })
      return { value, coverage, dataAt }
    },
  })
  async function listeners(session: Creator, tenant: string, series = "weekly", force = false) {
    try {
      return await endpoint.read(session, { tenant, series, today: calendar(now()).today }, force)
    } catch (error) {
      if (error instanceof Error && error.message === "Forbidden") throw error
      return { status: "unavailable", reason: "backend" } as const
    }
  }
  const key = await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"])
  const board = DashboardEmbed.define({
    key,
    now,
    epoch: (tenant) => account(tenant as Creator).epoch,
    read: (viewer) => listeners(viewer.tenant as Creator, viewer.tenant, String(viewer.variables.series)),
  })
  const viewer = (tenant: Creator, series = "weekly") => ({ tenant, boardRevision: 1, variables: { series } })
  function subscriptions(tenant: Creator) {
    const common = {
      allowed: async () => account(tenant).allowed,
      async sample() {
        const result = await listeners(tenant, tenant, "weekly", true)
        if (result.status !== "ok") throw Error("Unavailable sample: " + result.reason)
        return {
          columns: ["label", "value"],
          rows: [...result.value],
          cached: false,
          stale: false,
          truncated: false,
          dataAt: result.dataAt,
          executedAt: now(),
        }
      },
      send: (message: Delivery) =>
        options.email ? options.email(tenant + "@example.test", message) : outbox.send(message),
    }
    return {
      alert: InsightAlert.define({
        ...common,
        id: tenant + "-drop",
        rule: { column: "value", reduction: "last", comparison: "below", threshold: 3 },
      }),
      digest: DashboardDigest.define({ ...common, id: tenant + "-weekly" }),
    }
  }
  const jobs = { north: subscriptions("north"), south: subscriptions("south") }
  return {
    cache,
    outbox,
    listeners,
    jobs,
    now,
    issue: (tenant: Creator) => board.issue(viewer(tenant), now() + 300_000),
    embed: (tenant: Creator, series: string, grant: { expiry: number; signature: string }) =>
      board.read(grant, viewer(tenant, series)),
    revoke(tenant: Creator) {
      account(tenant).epoch++
    },
    optOut(tenant: Creator, listener: string) {
      const state = account(tenant)
      state.excluded.add(listener)
      state.privacyRevision++
      cache.invalidate(tenant)
    },
    allowEmail(tenant: Creator, allowed: boolean) {
      account(tenant).allowed = allowed
    },
    tick(tenant: Creator, kind: "alert" | "digest") {
      const { today, monday } = calendar(now())
      return jobs[tenant][kind].tick(kind === "alert" ? today : monday)
    },
  }
}
