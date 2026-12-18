import { Response } from "miniflare"
import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { table } from "@waystone/protocol/testing/lake"
import { denialFields, eventFields, identityFields, linkFields, repeatFields } from "@waystone/protocol/contract"
import { chromium, type Locator } from "playwright"
import { studioDemo, studioEvents } from "../examples/studio.ts"
import { createClient } from "@waystone/server"
import { local } from "./local.ts"

// Exercise the full capture → query → visualization → drill path in disposable D1.
const admin = crypto.randomUUID()
// Exercise the actual HTTP handler and execute the SQL it sends against a
// separate sink fixture. Only this fixture contains the historical event.
const now = Date.now()
const warehouse = new DatabaseSync(":memory:")
warehouse.exec("ATTACH ':memory:' AS waymark")
const writeEvent = table(warehouse, "events", eventFields)
table(warehouse, "identities", identityFields)
table(warehouse, "links", linkFields)
table(warehouse, "denials", denialFields)
table(warehouse, "repeats", repeatFields)
for (const { event, timestamp, properties, user_id } of [
  ...studioEvents(now),
  {
    event: "Year in Review Shared",
    timestamp: now - 400 * 86400000,
    properties: {},
    user_id: "historic",
  },
])
  writeEvent({
    project_id: "production",
    source: "server",
    subject: user_id,
    uuid: crypto.randomUUID(),
    event,
    distinct_id: user_id,
    is_identified: true,
    session_id: "s",
    device_id: "d",
    occurred_at_ms: timestamp,
    received_at_ms: timestamp,
    properties_json: JSON.stringify(properties),
  })
const runtime = await local({
  admin,
  secret: crypto.randomUUID(),
  assets: true,
  lake: JSON.stringify({
    production: { warehouse: "a".repeat(32) + "_test", token: "test", datasets: {}, reports: {} },
  }),
  outboundService: {
    type: "fetcher",
    handler: async (req) => {
      assert.equal(new URL(req.url).hostname, "api.sql.cloudflarestorage.com")
      const { query } = (await req.json()) as { query: string }
      return Response.json({ success: true, result: { rows: warehouse.prepare(query).all() } })
    },
  },
})
const browser = await chromium.launch().catch(async (e) => {
  await runtime.dispose()
  throw e
})
try {
  const origin = (await runtime.ready).origin
  const headers = { Authorization: "Bearer " + admin, "Content-Type": "application/json" }
  const { key } = (await (await fetch(origin + "/v1/production/key", { headers })).json()) as { key: string }
  const api = createClient({ origin, environment: "production", key })
  for (const { user_id, ...event } of studioEvents(now)) await api.capture({ id: user_id }, event)
  for (const action of [{ op: "refresh", name: "events" }, ...studioDemo(now)]) {
    const response = await fetch(origin + "/v1/production/studio", {
      headers,
      method: "POST",
      body: JSON.stringify(action),
    })
    assert(response.ok, await response.text())
  }
  const page = await browser.newPage({
    viewport: { width: 1440, height: 1000 },
    deviceScaleFactor: process.env.CHART_SHOTS ? 2 : 1,
  })
  page.setDefaultTimeout(6000)
  const errors: string[] = []
  page.on("pageerror", (e) => errors.push(e.message))
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(m.text())
  })
  const shot = async (name: string, el: Locator) => {
    if (process.env.CHART_SHOTS) {
      await page.mouse.move(0, 0)
      await page.evaluate(() => document.fonts.ready)
      await el.screenshot({ path: process.env.CHART_SHOTS + "/" + name + ".png", animations: "disabled" })
    }
  }
  const button = (name: string) => page.getByRole("button", { name, exact: true })
  await page.goto(origin + "/?env=production#studio/year_in_review")
  await page.getByLabel("Admin token").fill(admin)
  await button("Sign in").click()
  await page.getByText("Export this view").waitFor()
  const tile = (n: number) => page.locator('[data-report="' + n + '"]')
  const funnel = tile(1)
  await funnel.getByText("50%", { exact: true }).waitFor()
  assert.equal(
    await funnel
      .locator(".funnel-track span")
      .evaluateAll((bars) =>
        bars
          .map((b) => b.getBoundingClientRect().width / b.parentElement!.getBoundingClientRect().width)
          .map((x) => Math.round(100 * x)),
      )
      .then((xs) => xs.join(",")),
    "100,75,50",
  )
  await shot("funnel", funnel)
  await shot("grid", page.locator(".dashboard-grid"))
  await funnel.getByRole("button", { name: /Completed · 4 · Inspect people/ }).click()
  const people = page.getByRole("dialog")
  await people.getByText("member-3", { exact: true }).waitFor()
  assert.equal(await people.locator("tbody tr").count(), 4)
  await page.keyboard.press("Escape")
  await tile(5).locator(".funnel-compare[open]").waitFor()
  await tile(5).getByText("Group · Start").waitFor()
  await shot("compare", tile(5))
  const flow = tile(8)
  await flow.locator(".flow-canvas").waitFor()
  assert((await flow.locator("path[opacity]").count()) >= 4)
  await shot("flow", flow)
  await flow.getByRole("button", { name: "Matrix" }).click()
  const cell = flow.getByRole("button", { name: /Completed → Year in Review Gift Clicked/ })
  await cell.focus()
  await page.keyboard.press("Enter")
  await flow.getByText(/1 person/).waitFor()
  await shot("matrix", flow)
  await flow.getByRole("button", { name: "People" }).click()
  await people.getByText("member-1", { exact: true }).waitFor()
  assert.equal(await people.locator("tbody tr").count(), 1)
  await button("Close").click()
  await flow.getByRole("button", { name: "Flow", exact: true }).click()
  const journey = tile(9)
  await journey.getByText("8 journeys", { exact: true }).waitFor()
  await shot("journey", journey)
  await journey
    .locator(".journey-choices")
    .getByRole("button", { name: /Year in Review Opened/ })
    .click()
  await journey.getByText(/2 journeys ended here/).waitFor()
  await journey.getByRole("button", { name: "People" }).click()
  await people.getByText("member-7", { exact: true }).waitFor()
  assert.equal(await people.locator("tbody tr").count(), 2)
  await button("Close").click()
  await journey.getByRole("button", { name: "All journeys" }).click()
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 820 })
    await flow.locator(".flow-canvas").waitFor()
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    if (width === 390) {
      await shot("phone-flow", flow)
      await shot("phone-funnel", funnel)
      await shot("phone-journey", journey)
    }
  }
  await page.setViewportSize({ width: 1440, height: 980 })
  await button("Queries").click()
  await page.locator('.sql-engine[data-engine="iceberg"]:visible').waitFor()
  const sql = page.getByRole("textbox", { name: "SQL", exact: true })
  await sql.fill(
    "SELECT event AS label,\n       count(DISTINCT user_id) AS value\nFROM events\nWHERE event LIKE 'Year in Review%'\nGROUP BY event\nHAVING count(*) >= :minimum\nORDER BY value DESC",
  )
  await page.getByRole("combobox", { name: "Type of :minimum", exact: true }).selectOption("number")
  await page.getByLabel(":minimum", { exact: true }).fill("1")
  await page
    .getByRole("combobox", { name: "Display", exact: true })
    .filter({ visible: true })
    .selectOption("horizontal")
  await sql.press("Control+Enter")
  await page.locator(".studio-ranks:visible").waitFor()
  await page.getByText("Year in Review Shared", { exact: true }).filter({ visible: true }).first().waitFor()
  await shot("sql", page.locator(".studio-workbench:visible"))
  await button("Reset").click()
  await button("Warehouse").click()
  await button("Query events").click()
  await page.locator('.sql-engine[data-engine="local"]:visible').waitFor()
  await button("Use Iceberg").click()
  await page.locator('.sql-engine[data-engine="iceberg"]:visible').waitFor()
  assert.equal(await sql.inputValue(), 'SELECT * FROM "events" LIMIT 100')
  await button("Reset").click()
  await button("Warehouse").click()
  await button("Query Iceberg events").click()
  await page.locator('.sql-engine[data-engine="iceberg"]:visible').waitFor()
  await button("Metrics").click()
  await page
    .getByRole("combobox", { name: "Definition", exact: true })
    .filter({ visible: true })
    .selectOption("sql")
  assert.equal(
    await page.getByRole("combobox", { name: "Query engine", exact: true }).inputValue(),
    "iceberg",
  )
  await page.getByLabel("Metric title", { exact: true }).fill("Historical shares")
  await page.getByLabel("Metric key", { exact: true }).fill("historic")
  await page
    .getByLabel("Membership SQL", { exact: true })
    .fill("SELECT user_id FROM events WHERE event='Year in Review Shared'")
  await button("Publish metric v1").click()
  await button("Members").click()
  await button("Run query").click()
  await page.getByRole("cell", { name: "historic", exact: true }).waitFor()
  assert.deepEqual(errors, [])
  console.log(
    "Chart geometry, funnel and path drill-downs, keyboard matrix, mobile sizing, Iceberg SQL and SQL membership verified.",
  )
} finally {
  warehouse.close()
  await browser.close()
  await runtime.dispose()
}
