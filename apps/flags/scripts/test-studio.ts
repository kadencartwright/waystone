import assert from "node:assert/strict"
import { chromium } from "playwright"
import { local } from "./local.ts"
import { createClient } from "../src/sdk.ts"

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
  await button("Materialize v1").click()
  await button("Query listeners").waitFor()
  await width()
  await button("Query listeners").click()
  await field("Title").fill("Repeat listeners")
  await page
    .getByRole("textbox", { name: "SQL", exact: true })
    .fill("SELECT user_id FROM listeners WHERE plays >= :minimum")
  await page.getByRole("combobox", { name: "Type of :minimum", exact: true }).selectOption("number")
  await field(":minimum").fill("2")
  await button("Preview").click()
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
  await page.goto(origin + "/?env=production#studio/listening_report")
  await page.getByLabel("Admin token").fill(viewer)
  await button("Sign in").click()
  await page.locator(".studio-frame").waitFor()
  assert.equal(await button("Queries").count(), 0)
  assert.equal(await button("Edit").count(), 0)
  assert.equal(await button("Inspect listeners@1").count(), 0)
  assert.equal(await button("Warehouse").count(), 0)
  await button("View data").click()
  await page.locator("td").first().waitFor()
  assert.deepEqual(errors, [])
  console.log(
    "Verified warehouse sync and modeling, typed endpoint, frozen audience, visual reports, team dashboard, event mapping and mobile layouts.",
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
