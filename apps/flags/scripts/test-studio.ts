import assert from "node:assert/strict"
import { chromium } from "playwright"
import { local } from "./local.ts"
import { createClient } from "@waystone/server"

const admin = crypto.randomUUID()
const runtime = await local({ admin, secret: crypto.randomUUID(), assets: true })
const browser = await chromium.launch().catch(async (err) => {
  await runtime.dispose()
  throw err
})
const page = await browser.newPage()
try {
  const origin = (await runtime.ready).origin
  const errors: string[] = []
  page.on("pageerror", (e) => errors.push(e.message))
  page.setDefaultTimeout(6000)
  const button = (name: string) => page.getByRole("button", { name, exact: true })
  const field = (name: string) =>
    page.locator(".studio").getByLabel(name, { exact: true }).filter({ visible: true })
  const wait = (text: string) => page.getByText(text, { exact: true }).first().waitFor()
  const width = async () => {
    for (const width of [980, 390, 320, 1280]) {
      await page.setViewportSize({ width, height: 820 })
      assert(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        "Studio overflows at " + width,
      )
    }
  }
  const { key } = (await (
    await fetch(origin + "/v1/production/key", { headers: { Authorization: "Bearer " + admin } })
  ).json()) as { key: string }
  const sdk = createClient({ origin, environment: "production", key })
  await sdk.capture({ id: "member_1" }, { event: "Viewed", properties: { plan: "plus" } })
  await sdk.capture({ id: "member_1" }, { event: "Played", properties: { plan: "plus" } })
  await page.goto(origin)
  await page.getByLabel("Admin token").fill(admin)
  await button("Sign in").click()
  await button("Governance").click()
  await button("Team & access").click()
  await page.getByLabel("Member name").fill("Studio reader")
  await page.getByLabel("Role", { exact: true }).selectOption("viewer")
  await button("Issue token").click()
  const viewer = await page.getByLabel("New team token").inputValue()
  await button("Done").click()
  await button("Studio").click()
  await button("Queries").click()
  await page.locator('.sql-engine[data-engine="iceberg"]:visible').waitFor()
  await page
    .getByText(/WAYSTONE_LAKE/)
    .first()
    .waitFor()
  assert(await button("Preview").filter({ visible: true }).isDisabled())
  await button("Warehouse").click()
  await button("Sync events").click()
  await wait("Refreshed events.")
  await button("Import snapshot").click()
  await field("Table name").fill("members")
  await field("JSON rows").fill(
    JSON.stringify([
      { user_id: "member_1", plays: 5 },
      { user_id: "member_2", plays: 0 },
    ]),
  )
  await button("Check columns").click()
  await button("Import rows").click()
  await button("Query members").waitFor()
  await button("New model").click()
  await field("Model name").fill("listeners")
  await field("Model SQL").fill(
    "SELECT e.user_id, m.plays, e.event, e.timestamp, e.properties FROM events e JOIN members m ON m.user_id=e.user_id WHERE m.plays>0 AND e.event='Played'",
  )
  await page.locator("dialog .sql-editor .sql-string").filter({ hasText: "'Played'" }).waitFor()
  await button("Materialize v1").click()
  await button("Query listeners").waitFor()
  await width()
  await button("Query listeners").click()
  await field("Title").fill("Repeat listeners")
  const sql = page.getByRole("textbox", { name: "SQL", exact: true })
  const paint = page.locator(".sql-editor:visible .sql-source")
  const multiline = "SELECT '<span>:inside</span>' AS sample" + "\n".repeat(18) + "FROM listeners"
  await sql.fill(multiline)
  // A malformed catalog must produce a recoverable error without unmounting the draft.
  const studioEndpoint = origin + "/v1/production/studio"
  await page.route(studioEndpoint, (route) => route.fulfill({ json: { queries: [] } }), { times: 1 })
  await button("Refresh").click()
  const refreshFailure = page.getByText(/Refresh failed. Showing the last available catalog/)
  await refreshFailure.waitFor()
  assert.equal(await sql.inputValue(), multiline)
  await button("Refresh").click()
  await refreshFailure.waitFor({ state: "hidden" })
  assert.equal(await sql.inputValue(), multiline)
  await paint.locator(".sql-string").waitFor()
  assert.equal(await paint.textContent(), multiline)
  assert.equal(await paint.locator(".sql-parameter").count(), 0)
  await sql.evaluate((field) => (field.scrollTop = 80))
  await page.waitForFunction(() => {
    const field = document.querySelector(".sql-editor textarea[aria-label='SQL']")
    return field && field.scrollTop > 0 && field.previousElementSibling?.scrollTop === field.scrollTop
  })
  await sql.fill("SELECT user_id FROM listeners WHERE plays >= :minimum")
  await paint.locator(".sql-parameter").filter({ hasText: ":minimum" }).waitFor()
  assert.deepEqual(await paint.locator(".sql-keyword").allTextContents(), ["SELECT", "FROM", "WHERE"])
  await page.getByRole("combobox", { name: "Type of :minimum", exact: true }).selectOption("number")
  await field(":minimum").fill("2")
  await sql.press("Control+Enter")
  await wait("member_1")
  await width()
  await button("Publish v1").click()
  await button("Run query").click()
  await button("Freeze audience").click()
  await field("Audience key").fill("listeners")
  await button("Create audience").click()
  await page.getByText(/Created listeners@1/).waitFor()
  await button("Endpoint").click()
  await button("Reveal version key").click()
  const token = await field("Version key").inputValue()
  const endpoint = await field("POST").inputValue()
  const body = await page.getByRole("textbox", { name: "JSON body", exact: true }).inputValue()
  assert.deepEqual(JSON.parse(body), { version: 1, values: { minimum: 2 } })
  const call = await fetch(endpoint, {
    method: "POST",
    body,
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
  })
  assert.deepEqual(((await call.json()) as { rows: unknown[] }).rows, [{ user_id: "member_1" }])
  page.once("dialog", (dialog) => dialog.accept())
  await button("Revoke current key").click()
  await page.getByText(/Revoked the previous/).waitFor()
  const expired = await fetch(endpoint, {
    method: "POST",
    body,
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
  })
  assert.equal(expired.status, 401)
  await button("Close").click()
  await button("Insights").click()
  await field("Title").fill("Member activity")
  await page.getByRole("combobox", { name: "Event source" }).selectOption("listeners")
  await field("Event").fill("Played")
  await button("Preview").click()
  await page.locator(".studio-frame:visible").waitFor()
  await button("Publish v1").click()
  await button("Run query").waitFor()
  assert.equal(await button("Use in experiment").count(), 0)
  await button("New insight").click()
  await field("Title").fill("Listeners")
  await field("Event").fill("Played")
  await button("Preview").click()
  await page.locator(".studio-frame:visible").waitFor()
  await button("Publish v1").click()
  await button("Add to dashboard").click()
  await field("Dashboard title").fill("Listening report")
  await button("Save dashboard").click()
  await page.locator(".studio-frame:visible").waitFor()
  await width()
  const refreshed = page.waitForRequest((request) => {
    if (!request.url().endsWith("/studio") || request.method() !== "POST") return false
    const body = request.postDataJSON()
    return body.op === "tile" && body.index === 0 && body.refresh === true
  })
  await button("Refresh Listeners").click()
  await refreshed
  const chart = page.locator(".studio-frame:visible")
  const bounds = await chart.boundingBox()
  assert(bounds)
  await chart.click({ position: { x: bounds.width - 2, y: 32 } })
  await page.getByRole("dialog").getByText("member_1", { exact: true }).waitFor()
  await button("Close").click()
  await button("Edit").click()
  await wait("Edit dashboard")
  await page.getByText("Organization and access", { exact: true }).click()
  await field("Folder").fill("Release checks")
  await field("Tags").fill("launch, playback")
  await page.getByText("Sections, tabs and annotations", { exact: true }).click()
  await page.getByRole("combobox", { name: "Layout", exact: true }).selectOption("tabs")
  await button("Add tab").click()
  await field("Tab name").fill("Context")
  await button("Add annotation").click()
  await field("Annotation").fill("Playback launched")
  await page.getByText("Default filters and controls", { exact: true }).click()
  await button("Add control").click()
  await field("Control label").fill("Minimum plays")
  await field("Control key").fill("plays")
  await page.getByRole("dialog").getByRole("combobox", { name: "Type", exact: true }).selectOption("number")
  await field("Default").fill("2")
  await button("Add choice").click()
  const overrides = page.getByPlaceholder('{"pathname":"/listen"}').first()
  await overrides.fill("{")
  await field("Choice label").fill("At least two")
  assert.equal(await overrides.inputValue(), "{")
  assert.equal(await overrides.evaluate((node) => (node as HTMLInputElement).checkValidity()), false)
  await overrides.fill("")
  await button("Add choice").click()
  await field("Choice label").last().fill("At least ten")
  await field("Choice value").last().fill("10")
  await button("Add note").click()
  await field("Markdown").fill("# Rollout\n**Playback** is available to all members.")
  const lastTile = page.locator(".dashboard-edit-card").last()
  await lastTile.getByRole("combobox", { name: "Tab", exact: true }).selectOption({ label: "Context" })
  await lastTile.getByRole("combobox", { name: "Width (columns)", exact: true }).selectOption("8")
  await button("Add report").click()
  await lastTile
    .getByRole("combobox", { name: "Saved query", exact: true })
    .selectOption("repeat_listeners@1")
  await lastTile.getByRole("combobox", { name: "Bind :minimum", exact: true }).selectOption("plays")
  await lastTile.getByRole("combobox", { name: "Tab", exact: true }).selectOption({ label: "Context" })
  await button("Save dashboard").click()
  await page
    .locator(".dashboard-content")
    .getByText(/Playback launched/)
    .filter({ visible: true })
    .first()
    .waitFor()
  await button("Context").click()
  await page.locator(".dashboard-note strong").getByText("Playback").waitFor()
  await wait("member_1")
  await page
    .getByRole("combobox", { name: "Minimum plays", exact: true })
    .selectOption({ label: "At least ten" })
  await button("Apply filters").click()
  await wait("No rows match this query.")
  await button("Reset to saved").click()
  await wait("member_1")
  await width()
  await button("Overview").click()
  await page.locator(".studio-frame:visible").waitFor()
  for (const format of ["CSV", "PNG"]) {
    const [file] = await Promise.all([page.waitForEvent("download"), button(format).click()])
    assert.equal(file.suggestedFilename(), "listening_report." + format.toLowerCase())
    assert.equal(await file.failure(), null)
    await file.delete()
  }
  await button("Share").click()
  await page.getByLabel("Password (optional)", { exact: true }).fill("test-password")
  await button("Create external link").click()
  const shared = await page.getByLabel("External link", { exact: true }).inputValue()
  assert.match(shared, /\/shared\?env=production#share\/[a-f0-9]{64}$/)
  assert((await page.getByLabel("Embed code").inputValue()).includes(shared))
  const guest = await browser.newPage()
  guest.setDefaultTimeout(6000)
  guest.on("pageerror", (e) => errors.push(e.message))
  await guest.goto(shared)
  await guest.getByLabel("Dashboard password").fill("test-password")
  await guest.getByRole("button", { name: "Open dashboard" }).click()
  await guest.locator(".studio-frame").waitFor()
  assert.equal(await guest.getByRole("button", { name: "Edit" }).count(), 0)
  await guest.getByRole("button", { name: "Context" }).click()
  await guest.getByText("member_1", { exact: true }).waitFor()
  await button("Revoke external link").click()
  await button("Create external link").waitFor()
  await guest.reload()
  await guest.getByText("Link unavailable").waitFor()
  await guest.close()
  await button("Close").click()
  const remote = await fetch(origin + "/v1/staging/studio", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + admin },
    body: JSON.stringify({
      op: "save",
      expected: 0,
      query: {
        name: "other",
        title: "Staging metric",
        chart: "number",
        params: {},
        ttlSeconds: 60,
        sql: "SELECT 42 AS value",
      },
    }),
  })
  assert.equal(remote.status, 200, await remote.text())
  await button("Duplicate").click()
  await page.getByText("Other environments", { exact: true }).click()
  await field("Environment name").fill("staging")
  await button("Load reports").click()
  await page.getByRole("combobox", { name: "Add a report from staging", exact: true }).selectOption("other@1")
  await button("Save dashboard").click()
  await page.locator(".dashboard-grid .studio-number").filter({ hasText: "42" }).waitFor()
  await page.getByRole("heading", { name: "Listening report copy", exact: true }).waitFor()
  await page.locator(".studio").getByRole("button", { name: "History", exact: true }).click()
  page.once("dialog", (dialog) => dialog.accept())
  await button("Archive dashboard").click()
  await button("Restore from history").click()
  await button("Restore v1").click()
  await page.getByText(/Revision 3 · 4 tiles/).waitFor()
  await button("Bulk archive").click()
  await page.getByRole("checkbox", { name: /Listening report copy/ }).check()
  page.once("dialog", (dialog) => dialog.accept())
  await button("Archive selected (1)").click()
  await button("Restore from history").waitFor()
  await page.getByRole("combobox", { name: "Dashboard", exact: true }).selectOption("listening_report")
  await page.locator(".studio-frame:visible").waitFor()
  await button("Inspect listeners@1").click()
  assert.equal(await field("Event").inputValue(), "Played")
  await button("Funnel").click()
  await field("Step 1").fill("Viewed")
  await field("Step 2").fill("Played")
  await field("Breakdown").fill("plan")
  await button("Preview").click()
  await wait("plus")
  await width()
  await button("Retention").click()
  await button("Preview").click()
  await wait("No rows match this query.")
  await button("Reset").click()
  await button("Use in experiment").click()
  await page.getByText(/Added listeners_v1/).waitFor()
  await button("Metrics").click()
  await field("Metric title").fill("Weekly active listeners")
  await field("Metric key").fill("weekly")
  await field("Event name").fill("Played")
  await button("Publish metric v1").click()
  await wait("weekly v1")
  await width()
  await button("Members").click()
  await button("Run query").click()
  await wait("member_1")
  await button("Event catalog").click()
  await wait("listeners_v1")
  page.once("dialog", (dialog) => dialog.accept())
  await button("Sign out").click()
  await button("Sign in").waitFor()
  // Large boards should render all placeholders without charging for 100 queries on open.
  const seeded = await fetch(origin + "/v1/production/studio", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + admin },
    body: JSON.stringify({
      op: "dashboard",
      expected: 0,
      dashboard: {
        name: "many_reports",
        title: "Many reports",
        tiles: Array.from({ length: 100 }, (_, i) => ({
          name: "listeners",
          version: 1,
          title: "Chart " + i,
          chart: "line",
          values: {},
        })),
      },
    }),
  })
  assert.equal(seeded.status, 200, await seeded.text())
  await page.goto(origin + "/?env=production#studio/listening_report")
  await page.getByLabel("Admin token").fill(viewer)
  await button("Sign in").click()
  await page.locator(".studio-frame").waitFor()
  assert.equal(await button("Queries").count(), 0)
  assert.equal(await button("Edit").count(), 0)
  assert.equal(await button("Inspect listeners@1").count(), 0)
  assert.equal(await button("Warehouse").count(), 0)
  await button("Context").click()
  await wait("member_1")
  await page
    .getByRole("combobox", { name: "Minimum plays", exact: true })
    .selectOption({ label: "At least ten" })
  await button("Apply filters").click()
  await wait("No rows match this query.")
  await button("Overview").click()
  await button("View data").click()
  await page.locator("td").first().waitFor()
  const loaded = new Set<number>()
  page.on("request", (request) => {
    if (request.url().endsWith("/studio") && request.method() === "POST") {
      const body = request.postDataJSON()
      if (body.op === "tile" && body.dashboard === "many_reports") loaded.add(body.index)
    }
  })
  await page.getByRole("combobox", { name: "Dashboard", exact: true }).selectOption("many_reports")
  await button("Load all").waitFor()
  const reports = page.locator(".dashboard-grid [data-report]")
  assert.equal(await reports.count(), 100)
  await reports.first().locator(".studio-frame").waitFor()
  assert(!loaded.has(99))
  await reports.last().scrollIntoViewIfNeeded()
  await reports.last().locator(".studio-frame").waitFor()
  assert(loaded.has(99) && loaded.size < 100)
  assert.deepEqual(errors, [])
  console.log(
    "Verified warehouse sync and modeling, typed endpoint, frozen audience, visual reports, dashboard controls, sharing, exports, history, event mapping and mobile layouts.",
  )
} catch (e) {
  console.error(
    (
      await page
        .locator(".studio")
        .innerText({ timeout: 1000 })
        .catch(() => "")
    ).slice(0, 1800),
  )
  throw e
} finally {
  await browser.close()
  await runtime.dispose()
}
