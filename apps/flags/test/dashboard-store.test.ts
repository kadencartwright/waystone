import { afterAll, beforeAll, expect, it } from "vitest"
import { local } from "../scripts/local.ts"

const owner = crypto.randomUUID()
let mf: Awaited<ReturnType<typeof local>>
beforeAll(async () => {
  mf = await local({ admin: owner, secret: crypto.randomUUID() })
})
afterAll(async () => mf?.dispose())
function api(env: string) {
  return async (body?: unknown, status = 200, token = owner, path = "studio") => {
    const response = await fetch((await mf.ready).origin + "/v1/" + env + "/" + path, {
      method: body === undefined ? "GET" : path === "members" ? "PUT" : "POST",
      body: JSON.stringify(body),
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    })
    const data = (await response.json()) as any
    expect(response.status, JSON.stringify(data)).toBe(status)
    return data
  }
}
const query = {
  name: "sales",
  title: "Sales",
  params: {},
  chart: "number",
  ttlSeconds: 60,
  sql: "SELECT 42 AS value",
}
const tile = { name: "sales", version: 1, values: {}, chart: "number", id: "fixed" }
const board = { name: "pilot", title: "Pilot", tiles: [tile] }
const publish = { op: "dashboard", dashboard: board, expected: 0 }
const read = { op: "tile", dashboard: "pilot", version: 1, index: 0 }
const save = { op: "save", query, expected: 0 }
const member = (call: ReturnType<typeof api>, role = "viewer") =>
  call({ name: crypto.randomUUID(), role }, 201, owner, "members")

it("authorizes board and tile on every read and merges layout edits without trusting client-selected data", async () => {
  const call = api("roles")
  const editor = await member(call),
    viewer = await member(call),
    excluded = await member(call)
  await call({ ...save, query: { ...query, params: { fixed: "number" }, sql: "SELECT :fixed AS value" } })
  await call({
    ...publish,
    dashboard: {
      ...board,
      tiles: [{ ...tile, values: { fixed: 19 } }],
      access: "private",
      viewers: [viewer.id],
      editors: [editor.id],
    },
  })
  expect((await call(undefined, 200, excluded.token)).dashboards).toEqual([])
  await call({ ...read, actor: { role: "owner" } }, 404, excluded.token)
  const redacted = (await call(undefined, 200, editor.token)).dashboards[0]
  expect(redacted).toMatchObject({ canEdit: true, tiles: [{ values: {} }] })
  expect(redacted.viewers).toBeUndefined()
  await call({ ...publish, expected: 1, actor: { role: "owner" } }, 403, viewer.token)
  await call(
    { ...publish, expected: 1, dashboard: { ...board, tiles: [{ ...tile, id: "new" }] } },
    403,
    editor.token,
  )
  await call(
    {
      ...publish,
      expected: 1,
      dashboard: {
        ...redacted,
        access: "team",
        tiles: [
          { ...tile, name: "abc", values: { fixed: 88 }, width: 8 },
          { kind: "text", text: "Note" },
        ],
      },
    },
    200,
    editor.token,
  )
  expect((await call({ ...read, version: 2 }, 200, viewer.token)).rows).toEqual([{ value: 19 }])
  await call({ ...read, version: 2 }, 404, excluded.token)
  await call({ op: "dashboardHistory", name: "pilot" }, 403, viewer.token)
  await call({ ...read, op: "drill", version: 2, label: "A" }, 403, editor.token)
  expect((await call(undefined)).dashboards[0].tiles[0]).toMatchObject({
    width: 8,
    name: "sales",
    values: { fixed: 19 },
  })
})

it("shares only the pinned view, checks expiry and password and revokes links on rotation, edit and explicit revoke", async () => {
  const call = api("links")
  await call(save)
  await call(publish)
  const share = { op: "dashboardShare", name: "pilot", expected: 1 }
  await call({ ...share, expiresAt: Date.now() - 1000 }, 400)
  const { token } = await call({ ...share, password: "longpassword" })
  const get = (body: unknown, status = 200, key = token) => call(body, status, key, "shared")
  await get({}, 401)
  await get({ password: "wrong" }, 401)
  const publicBoard = await get({ password: "longpassword" })
  expect(publicBoard.tiles[0].name).toBe("")
  expect(JSON.stringify(publicBoard)).not.toContain("longpassword")
  expect((await get({ index: 0, password: "longpassword", dashboard: "other", refresh: true })).rows).toEqual(
    [{ value: 42 }],
  )
  await get({ password: "longpassword", index: 5 }, 400)
  await call({ op: "shared", key: token }, 400)
  const replacement = await call(share)
  await get({ password: "longpassword" }, 404)
  await get({}, 200, replacement.token)
  await call({ ...share, op: "dashboardUnshare" })
  await get({}, 404, replacement.token)
  const third = await call(share)
  await call({ ...publish, expected: 1 })
  await get({}, 404, third.token)
})

it("retains revisions and stable tile identifiers on large boards, archive and restore without restoring revoked access", async () => {
  const call = api("history")
  await call(save)
  const large = { ...board, tiles: Array.from({ length: 60 }, (_, i) => ({ ...tile, id: "t" + i })) }
  await call({ ...publish, dashboard: large })
  await call({ ...publish, expected: 1, dashboard: { ...board, access: "private" } })
  const named = { name: "pilot", expected: 2 }
  await call({ ...named, op: "dashboardDelete" })
  await call({ ...read, version: 3 }, 409)
  const versions = (await call({ ...named, op: "dashboardHistory" })).versions
  expect(versions.map((b: { version: number }) => b.version)).toEqual([3, 2, 1])
  expect(versions[2].tiles[59].id).toBe("t59")
  await call({ ...named, op: "dashboardRestore", version: 1 }, 409)
  await call({ ...named, op: "dashboardRestore", expected: 3, version: 1 })
  expect((await call()).dashboards[0]).toMatchObject({ version: 4, access: "private", archived: false })
  expect((await call({ ...read, version: 4, index: 59 })).rows).toEqual([{ value: 42 }])
  await call({ ...publish, expected: 4, dashboard: { ...board, tiles: [tile, tile] } }, 400)
  await call(
    {
      ...publish,
      expected: 4,
      dashboard: { ...board, tiles: [{ kind: "image", url: "javascript:alert()" }] },
    },
    400,
  )
})

it("enforces typed choices across multiple parameters and never returns their hidden mappings to viewers", async () => {
  const call = api("choices")
  const viewer = await member(call)
  await call({
    ...save,
    query: {
      ...query,
      params: { a: "number", b: "text" },
      sql: "SELECT :a AS value, :b='hidden' AS matched",
    },
  })
  const parameterized = { ...tile, values: { a: 0, b: "" }, bindings: { a: "region", b: "region" } }
  const variables = [
    {
      key: "region",
      type: "text",
      label: "Region",
      default: "west",
      options: [
        { label: "West", value: "west", values: { a: 1, b: "hidden" } },
        { label: "East", value: "east", values: { a: 2, b: "other" } },
      ],
    },
  ]
  await call({ ...publish, dashboard: { ...board, tiles: [parameterized], variables } })
  expect(JSON.stringify(await call(undefined, 200, viewer.token))).not.toContain("hidden")
  expect((await call(read)).rows).toEqual([{ value: 1, matched: 1 }])
  const choose = (region: string, status = 200) =>
    call({ ...read, variables: { region }, filters: { days: 3 } }, status, viewer.token)
  expect(await choose("east")).toMatchObject({ rows: [{ value: 2, matched: 0 }], ignored: ["days"] })
  await choose("north", 400)
  await call({ ...read, filters: { filters: [] } }, 403, viewer.token)
  await call({ ...read, variables: { unknown: 1 } }, 403, viewer.token)
})

it("separates cached variants, pins metric cohorts and drills into exactly the chosen population", async () => {
  const call = api("controls")
  const asOf = Date.parse("2026-11-04T12:00:00Z")
  await call({
    op: "import",
    name: "visits",
    columns: { user_id: "TEXT", timestamp: "INTEGER", event: "TEXT", properties: "TEXT" },
    rows: ["a", "b"].map((user_id) => ({
      user_id,
      timestamp: asOf,
      event: "Read",
      properties: JSON.stringify({ name: user_id }),
    })),
  })
  await call({
    op: "defineMetric",
    metric: { key: "paid", title: "Paid", kind: "sql", sql: "SELECT 'a' AS user_id" },
    expected: 0,
  })
  await call({
    ...save,
    query: {
      ...query,
      sql: undefined,
      insight: { kind: "trend", events: ["Read"], source: "visits", asOf, days: 2 },
    },
  })
  await call({
    ...publish,
    dashboard: {
      ...board,
      filters: { days: 1 },
      tiles: [tile, { ...tile, id: "alone", ignoreFilters: true }, { kind: "experiments" }],
    },
  })
  const [cohort] = (await call()).cohorts
  expect(cohort).toBe("members_paid@1")
  const subset = { ...read, filters: { cohort } }
  expect((await call(subset)).rows).toEqual([{ label: "2026-11-04", value: 1 }])
  expect((await call(read)).rows).toEqual([{ label: "2026-11-04", value: 2 }])
  expect((await call(subset)).cached).toBe(true)
  expect((await call({ ...subset, refresh: true })).cached).toBe(false)
  expect((await call({ ...subset, index: 1 })).rows).toHaveLength(2)
  expect((await call({ ...subset, index: 2 })).columns).toContain("exposures")
  expect((await call({ ...subset, op: "drill", label: "2026-11-04" })).rows).toEqual([{ user_id: "a" }])
  expect(
    (
      await call({
        ...read,
        op: "drill",
        label: "2026-11-04",
        filters: { filters: [{ property: "name", value: "b" }] },
      })
    ).rows,
  ).toEqual([{ user_id: "b" }])
  await call({ ...read, filters: { cohort: "sales@1" } }, 400)
})

it("resolves remote pinned queries only for the deployment owner", async () => {
  const call = api("here")
  const admin = await member(call, "admin")
  await api("there")(save)
  const dashboard = { ...board, tiles: [{ ...tile, environment: "there" }] }
  await call({ ...publish, dashboard }, 403, admin.token)
  await call({ ...publish, dashboard })
  expect((await call(read)).rows).toEqual([{ value: 42 }])
  expect((await call(undefined, 200, admin.token)).dashboards).toEqual([])
  await call(read, 404, admin.token)
  await call({ op: "dashboardShare", name: "pilot", expected: 1 }, 400)
})

it("archives a selection atomically even when a later board conflicts", async () => {
  const call = api("archive")
  await call(save)
  await call(publish)
  await call({ ...publish, dashboard: { ...board, name: "another" } })
  const archive = (expected: number) => ({
    op: "dashboardArchive",
    boards: [
      { name: "pilot", expected: 1 },
      { name: "another", expected },
    ],
  })
  await call(archive(2), 409)
  expect((await call()).dashboards.every((b: { version: number }) => b.version === 1)).toBe(true)
  await call(archive(1))
  expect((await call()).dashboards.every((b: { archived: boolean }) => b.archived)).toBe(true)
})
