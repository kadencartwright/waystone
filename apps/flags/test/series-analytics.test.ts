import { expect, it, vi } from "vitest"
import { local } from "../scripts/local.ts"
import { studioDemo } from "../examples/studio.ts"
import { createClient } from "@waystone/server"
import {
  createSeriesAnalyticsAdapter,
  seriesEndpoints,
  type SeriesCredentials,
  type SeriesEndpoint,
  type SeriesRequest,
} from "@waystone/server/series-analytics"

const [monthly, clicks, weekly, daily] = seriesEndpoints
const scope = { productionSeriesId: "sunrise", productionSeriesPathname: "/sunrise" }
const base = {
  origin: "https://waystone.invalid",
  environment: "preview",
  projectId: "123",
  scope,
  credentials: Object.fromEntries(
    seriesEndpoints.map((name, i) => [name, { key: "wq_" + String(i).repeat(64), version: i + 1 }]),
  ) as SeriesCredentials,
  authorize: () => true,
}
const body = { refresh: "cache", variables: { series_id: "sunrise" } } as const
const path = (name: SeriesEndpoint) => "https://local.invalid/api/projects/123/endpoints/" + name + "/run"
const query = (name: SeriesEndpoint, data: SeriesRequest) =>
  new Request(path(name), {
    method: "POST",
    headers: { Authorization: "Bearer ignored", "Content-Type": "application/json" },
    body: JSON.stringify(data),
  })
const kpi = () => ({
  rows: [{ value: 7 }],
  columns: ["value"],
  cached: false,
  version: 1,
  stale: false,
  truncated: false,
  dataAt: Date.now() - 1000,
  executedAt: Date.now(),
})

it("binds credentials and requests to the authorized series and recognized routes", async () => {
  const send = vi.fn<typeof fetch>(async () => Response.json(kpi()))
  const allowed = vi.fn(() => false)
  const { run, fetchImpl } = createSeriesAnalyticsAdapter({ ...base, fetch: send, authorize: allowed })
  expect((await fetchImpl(query(monthly, body))).status).toBe(403)
  allowed.mockReturnValue(true)
  await expect(run(monthly, { ...body, variables: { series_id: "sun" } })).rejects.toThrow()
  await expect(run(clicks, { ...body, variables: { pathname: "/" } })).rejects.toThrow()
  expect((await fetchImpl(path(monthly).replace("123", "456"), { method: "POST" })).status).toBe(404)
  expect((await fetchImpl(path(monthly).replace("/run", "/"))).status).toBe(404)
  expect((await fetchImpl(query(clicks, body))).status).toBe(403)
  expect(send).not.toHaveBeenCalled()
  const response = await fetchImpl(query(monthly, { ...body, refresh: "force" }))
  expect(await response.json()).toEqual({ columns: ["value"], results: [[7]], hasMore: false })
  expect(allowed).toHaveBeenCalledWith(scope, monthly)
  const [url, init] = send.mock.calls[0]
  expect(url).toBe(base.origin + "/v1/preview/queries/" + monthly)
  expect(init?.redirect).toBe("error")
  expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer " + base.credentials[monthly].key)
  expect(JSON.parse(String(init?.body))).toEqual({ version: 1, values: body.variables, refresh: true })
})

it("fails closed on stale, truncated, mis-versioned or incomplete data", async () => {
  for (const invalid of [
    { stale: true },
    { stale: undefined },
    { truncated: true },
    { version: 2 },
    { dataAt: Date.now() - 1_200_100 },
    { dataAt: Date.now() + 1_000 },
    { rows: [] },
    { rows: [{ value: "4" }] },
    { rows: [{ value: -1 }] },
    { rows: [{ value: 1 }, { value: 1 }] },
    { columns: ["wrong"] },
    { cached: true },
  ]) {
    const { fetchImpl } = createSeriesAnalyticsAdapter({
      ...base,
      fetch: async () => Response.json({ ...kpi(), ...invalid }),
    })
    const reply = await fetchImpl(query(monthly, { ...body, refresh: "force" }))
    expect(reply.status).toBe(503)
    expect(await reply.json()).toEqual({ error: "Series analytics unavailable" })
  }
})

it("checks complete Chicago calendar buckets and rejects cached responses from yesterday", async () => {
  const now = Date.parse("2026-03-09T05:03:00Z")
  vi.spyOn(Date, "now").mockReturnValue(now)
  try {
    const rows = ["02", "03", "04", "05", "06", "07", "08", "09"].map((d) => ({
      date: "2026-03-" + d,
      value: 0,
    }))
    let result = { ...kpi(), version: 4, columns: ["date", "value"], rows }
    const { run } = createSeriesAnalyticsAdapter({ ...base, fetch: async () => Response.json(result) })
    expect((await run(daily, body)).results.at(-1)).toEqual(["2026-03-09", 0])
    for (const bad of [rows.slice(1), rows.toReversed(), [...rows.slice(1), rows[7]]]) {
      result = { ...result, rows: bad }
      await expect(run(daily, body)).rejects.toThrow(/chronological/)
    }
    result = { ...result, rows, cached: true, dataAt: now - 300000, executedAt: now - 240000 }
    await expect(run(daily, body)).rejects.toThrow(/stale/)
  } finally {
    vi.restoreAllMocks()
  }
})

it("runs the four published Studio queries through the application transport, including force refresh", async () => {
  const admin = crypto.randomUUID()
  const mf = await local({ admin, secret: crypto.randomUUID() })
  try {
    const origin = (await mf.ready).origin
    const api = async (body?: unknown) => {
      const response = await fetch(origin + "/v1/preview/" + (body ? "studio" : "key"), {
        method: body ? "POST" : "GET",
        headers: { Authorization: "Bearer " + admin, "Content-Type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      })
      expect(response.status, await response.clone().text()).toBe(200)
      return (await response.json()) as { key: string }
    }
    const client = createClient({ origin, environment: "preview", key: (await api()).key })
    await client.capture(
      { id: "a" },
      { event: "Related Resource Clicked", properties: { $host: "example.test", $pathname: "/sunrise" } },
    )
    await api({ op: "refresh", name: "events" })
    for (const task of studioDemo(Date.now())) {
      if (
        task.op === "import" ||
        (task.op === "model" && task.name.startsWith("listener_")) ||
        (task.op === "save" && task.query.name.startsWith("series_analytics_"))
      )
        await api(task)
    }
    const credentials = {} as SeriesCredentials
    for (const name of seriesEndpoints)
      credentials[name] = { version: 1, key: (await api({ op: "key", name, version: 1 })).key }
    const { run, fetchImpl } = createSeriesAnalyticsAdapter({ ...base, origin, credentials })
    expect((await run(monthly, body)).results).toEqual([[5]])
    expect((await run(monthly, { ...body, refresh: "force" })).results).toEqual([[5]])
    expect((await run(daily, body)).results).toHaveLength(8)
    expect((await run(weekly, body)).results.length).toBeGreaterThanOrEqual(5)
    const response = await fetchImpl(query(clicks, { refresh: "cache", variables: { pathname: "/sunrise" } }))
    expect(response.status, await response.clone().text()).toBe(200)
    expect(await response.json()).toMatchObject({
      columns: ["date", "value"],
      results: expect.arrayContaining([[expect.any(String), 1]]),
    })
    for (const [seriesId, total] of [
      ["evening", 1],
      ["empty", 0],
    ] as const) {
      const request = { refresh: "force", variables: { series_id: seriesId } } as const
      const pathname = "/" + seriesId
      const other = createSeriesAnalyticsAdapter({
        ...base,
        origin,
        credentials,
        scope: { productionSeriesId: seriesId, productionSeriesPathname: pathname },
      })
      expect((await other.run(monthly, request)).results).toEqual([[total]])
      for (const name of [daily, weekly] as const) {
        const buckets = (await other.run(name, request)).results
        expect(buckets.reduce((sum, [, value]) => sum + value, 0)).toBe(total)
      }
      expect(
        (await other.run(clicks, { refresh: "force", variables: { pathname } })).results.every(
          ([, v]) => v === 0,
        ),
      ).toBe(true)
    }
    await client.capture(
      { id: "b" },
      { event: "Related Resource Clicked", properties: { $pathname: "/sunrise" } },
    )
    await expect(run(clicks, { refresh: "cache", variables: { pathname: "/sunrise" } })).rejects.toThrow(
      /stale/,
    )
  } finally {
    await mf.dispose()
  }
})
