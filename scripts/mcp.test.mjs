import { strict as assert } from "node:assert"
import { after, before, test } from "node:test"
import { fileURLToPath } from "node:url"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { createClient } from "../apps/flags/src/sdk.ts"
import { studioDemo, studioEvents } from "../apps/flags/examples/studio.ts"

const owner = crypto.randomUUID()
let runtime, origin, admin, viewer
const policy = {
  boards: ["year_in_review", "series_analytics", "copy", "launch"],
  outputs: {
    "recap_funnel@1": ["label", "value"],
    "series_analytics_unique_monthly_listeners@1": ["value"],
    "headline@1": ["value"],
  },
  events: ["Read"],
  sql: true,
}
async function request(body, token = owner, path = "studio", code = 200) {
  const res = await fetch(origin + "/v1/pilot/" + path, {
    method: !body ? "GET" : path.startsWith("members") ? "PUT" : "POST",
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
  })
  const value = await res.json()
  assert.equal(res.status, code, JSON.stringify(value))
  return value
}
const member = (role) => request({ role, name: crypto.randomUUID() }, owner, "members", 201)
before(async () => {
  const cwd = process.cwd()
  try {
    process.chdir(fileURLToPath(new URL("../apps/flags/", import.meta.url)))
    const { local } = await import("../apps/flags/scripts/local.ts")
    runtime = await local({ admin: owner, secret: crypto.randomUUID() })
    origin = (await runtime.ready).origin
  } finally {
    process.chdir(cwd)
  }
  admin = await member("admin")
  viewer = await member("viewer")
  const now = Date.now()
  const sdk = createClient({
    origin,
    environment: "pilot",
    key: (await request(undefined, owner, "key")).key,
  })
  for (const { user_id, ...event } of studioEvents(now)) await sdk.capture({ id: user_id }, event)
  await request({ op: "refresh", name: "events" })
  for (const action of studioDemo(now)) await request(action)
  await request({
    op: "dashboard",
    expected: 0,
    dashboard: { name: "internal", title: "Internal only", tiles: [] },
  })
})
after(async () => runtime?.dispose())

async function connect(t, user, write = false) {
  const client = new Client({ name: "test", version: "1" })
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("./mcp.mjs", import.meta.url))],
    stderr: "pipe",
    env: {
      WAYSTONE_ORIGIN: origin,
      WAYSTONE_ENVIRONMENT: "pilot",
      WAYSTONE_TOKEN: user.token,
      WAYSTONE_MCP_WRITE: write ? "1" : "0",
      WAYSTONE_MCP_POLICY: JSON.stringify(policy),
    },
  })
  let logs = ""
  transport.stderr.on("data", (chunk) => (logs += chunk))
  t.after(async () => {
    await client.close()
    assert(!logs.includes(user.token))
  })
  await client.connect(transport)
  const { tools } = await client.listTools()
  const invoke = async (name, args = {}, error = false) => {
    const result = await client.callTool({ name, arguments: args })
    assert.equal(!!result.isError, error, JSON.stringify(result.content).slice(0, 500))
    assert(!JSON.stringify(result).includes(user.token))
    return error ? result.content[0].text : result.structuredContent
  }
  return { tools, invoke }
}

test("stdio discovers only approved boards and runs approved outputs with the same choices as Studio", async (t) => {
  const { invoke, tools } = await connect(t, viewer)
  assert(tools.every((t) => t.annotations.readOnlyHint))
  assert(!tools.find((t) => t.name === "proposal_apply"))
  const { items } = await invoke("dashboard_list")
  assert.deepEqual(items.map((b) => b.name).sort(), ["series_analytics", "year_in_review"])
  const b = await invoke("dashboard_get", { name: "series_analytics" })
  assert(!JSON.stringify(b).includes("/sunrise"))
  const recap = await invoke("dashboard_get", { name: "year_in_review" })
  const result = await invoke("dashboard_run", { name: recap.name, version: 1, tiles: [recap.tiles[1].id] })
  assert.deepEqual(
    result.tiles[0].rows.map((r) => r.value),
    [8, 6, 4],
  )
  assert.equal(b.tiles[0].runnable, true)
  assert.equal(b.tiles[1].runnable, false)
  const read = { name: b.name, version: b.version, tiles: [b.tiles[0].id] }
  const rows = async (variables) => (await invoke("dashboard_run", { ...read, variables })).tiles[0].rows
  assert.deepEqual(await rows(), [{ value: 5 }])
  assert.deepEqual(await rows({ series: "evening" }), [{ value: 1 }])
  assert.deepEqual(await rows({ series: "upcoming" }), [{ value: 0 }])
  await invoke("dashboard_run", { ...read, version: 99 }, true)
  await invoke("dashboard_run", { ...read, variables: { series: "sun" } }, true)
  await invoke("dashboard_run", { ...read, tiles: [b.tiles[1].id] }, true)
  await invoke("dashboard_get", { name: "internal" }, true)
  await invoke("dashboard_get", { name: b.name, env: "other" }, true)
  await invoke("catalog_search", {}, true)
  await request({ revoke: true }, owner, "members/" + viewer.id)
  await invoke("dashboard_run", read, true)
})

const decision = (p, approve = true) => ({ op: "studioReview", id: p.id, digest: p.digest, approve })
const apply = (p) => ({ id: p.id, digest: p.digest, idempotencyKey: "intent-12345" })

test("a real MCP client proposes, gets independent Studio review and applies exactly once", async (t) => {
  const { invoke, tools } = await connect(t, admin, true)
  assert(tools.find((t) => t.name === "dashboard_propose" && !t.annotations.readOnlyHint))
  const copy = await invoke("dashboard_propose", {
    name: "copy",
    expected: 0,
    copyFrom: { name: "series_analytics", version: 1 },
    title: "Copied",
    edits: [{ op: "note", text: "Summary" }],
  })
  assert.equal(copy.state, "pending")
  assert.equal(copy.tileCount, 5)
  await invoke("dashboard_get", { name: "copy" }, true)
  await invoke("proposal_apply", apply(copy), true)
  await request(decision(copy), admin.token, "studio", 403)
  await request({ ...decision(copy), digest: "bad" }, owner, "studio", 409)
  await request(decision(copy))
  assert.equal((await invoke("proposal_get", { id: copy.id })).state, "approved")
  await invoke("proposal_apply", { ...apply(copy), digest: "a".repeat(64) }, true)
  await invoke("proposal_apply", { ...apply(copy), change: {} }, true)
  assert.equal((await invoke("proposal_apply", apply(copy))).version, 1)
  assert.equal((await invoke("proposal_apply", apply(copy))).replayed, true)
  await invoke("proposal_apply", { ...apply(copy), idempotencyKey: "different" }, true)
  const board = (await request()).dashboards.find((b) => b.name === "copy")
  assert.equal(board.access, "private")
  assert.equal(board.tiles[0].values.series_id, "sunrise")
  const patch = await invoke("dashboard_propose", {
    name: "copy",
    expected: 1,
    edits: [
      { op: "change", id: board.tiles[0].id, width: 10 },
      { op: "move", id: board.tiles[4].id, index: 0 },
    ],
  })
  await request(decision(patch))
  await invoke("proposal_apply", apply(patch))
  const updated = (await request()).dashboards.find((b) => b.name === "copy")
  assert.equal(updated.tiles[1].width, 10)
  assert.equal(updated.tiles[1].values.series_id, "sunrise")
  assert.equal(updated.tiles[0].text, "Summary")
  assert.equal(updated.version, 2)
  const history = await invoke("dashboard_history", { name: "copy" })
  assert.deepEqual(
    history.items.map((i) => i.version),
    [2, 1],
  )
  const restore = await invoke("dashboard_propose", { name: "copy", expected: 2, restoreVersion: 1 })
  await request(decision(restore))
  assert.equal((await invoke("proposal_apply", apply(restore))).version, 3)
  const restored = await invoke("dashboard_get", { name: "copy" })
  assert.equal(restored.tiles[0].id, board.tiles[0].id)
  const report = await invoke("insight_get", { name: "recap_funnel", version: 1 })
  assert.equal(report.windowHours, 1)
  assert(!report.filters)
})

test("insights, SQL and dashboards use the same authenticated, revision-checked publish path", async (t) => {
  const { invoke } = await connect(t, admin, true)
  const insight = { kind: "trend", events: ["Read"], days: 2 }
  const preview = await invoke("insight_preview", { insight })
  assert.equal(preview.rows.length, 2)
  await invoke("insight_preview", { insight: { ...insight, events: ["Unknown"] } }, true)
  const report = await invoke("insight_propose", {
    name: "activity",
    title: "Trend",
    chart: "line",
    expected: 0,
    insight,
  })
  await request(decision(report, false))
  await invoke("proposal_apply", apply(report), true)
  const q = {
    name: "headline",
    title: "Headline",
    chart: "number",
    expected: 0,
    sql: "SELECT 42 AS value, 'not for agents' AS private_text",
  }
  const sql = await invoke("query_propose", q)
  const stale = await invoke("query_propose", q)
  for (const entry of [sql, stale]) await request(decision(entry))
  await invoke("proposal_apply", apply(sql))
  await invoke("proposal_apply", apply(stale), true)
  const data = await invoke("query_run", { name: "headline", version: 1 })
  assert.deepEqual(data.rows, [{ value: 42 }])
  assert(!JSON.stringify(data).includes("not for agents"))
  const d = await invoke("dashboard_propose", {
    name: "launch",
    title: "Launch",
    expected: 0,
    edits: [{ op: "add", name: "headline", version: 1 }],
  })
  await request(decision(d))
  await invoke("proposal_apply", apply(d))
  assert.equal((await invoke("dashboard_get", { name: "launch" })).tiles[0].queryVersion, 1)
  const other = await member("admin")
  const update = await invoke("dashboard_propose", { name: "launch", title: "Next", expected: 1 })
  await request(decision(update), other.token)
  await request({ revoke: true }, owner, "members/" + other.id)
  await invoke("proposal_apply", apply(update), true)
  assert.equal((await invoke("dashboard_get", { name: "launch" })).version, 1)
})
