import assert from "node:assert/strict"
import { chromium } from "playwright"
import { createClient, renderedFlags, type Config } from "@waystone/server"
import { local } from "./local.ts"

const admin = "admin".repeat(12)
const runtime = await local({ assets: true, admin, secret: "secret".repeat(10) })
const browser = await chromium.launch()
try {
  const origin = (await runtime.ready).origin
  const read = async (path: string) => {
    const response = await fetch(origin + "/v1/production/" + path, {
      headers: { Authorization: "Bearer " + admin },
    })
    assert.equal(response.status, 200)
    return response.json()
  }
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.setDefaultTimeout(8000)
  const button = (name: string) => page.getByRole("button", { name, exact: true })
  const modal = page.getByRole("dialog")
  const panel = (name: string) =>
    page.locator("section").filter({ has: page.getByRole("heading", { name, exact: true }) })
  const delivery = panel("Lake delivery")
  const activity = panel("Recent activity")
  const viewed = "Share Access Option Viewed"
  const resolved = "Episode Access Link Creation Resolved"
  const key = "episode-share-unlocks"
  await page.goto(origin)
  await page.getByLabel("Admin token").fill(admin)
  await button("Sign in").click()
  await button("Event catalog").click()
  await button("Load sharing pilot").click()
  await page.getByText("Exposure · option-viewed-v1").waitFor()
  await delivery.getByText("Queue empty").waitFor()

  // A referenced definition cannot disappear from a valid draft.
  await button("Edit option-viewed-v1").click()
  await button("Remove definition").click()
  await modal.getByText(/Missing exposure definition/).waitFor()
  await modal.getByLabel("Producer").selectOption("server")
  await button("Save to draft").click()
  await panel(viewed).getByText("server", { exact: true }).waitFor()

  await button("New definition").click()
  await modal.getByLabel("Definition key").fill("link-created-v2")
  await modal.getByLabel("Event name").fill(resolved)
  await modal
    .getByLabel("Required properties (JSON)")
    .fill(JSON.stringify({ outcome: "created", surface: "copy" }))
  await button("Save to draft").click()
  await button("Map events").click()
  await modal.getByRole("combobox", { name: "link-created", exact: true }).selectOption("link-created-v2")
  await modal.getByLabel("Allow late outcomes for (minutes)").fill("45")
  await button("Save to draft").click()
  await page.getByText("link-created · link-created-v2").waitFor()
  await page.getByText("24h window + 45 min grace").waitFor()
  await button("Edit link-created-v1").click()
  await button("Remove definition").click()
  await modal.waitFor({ state: "hidden" })
  assert.equal(await button("Edit link-created-v1").count(), 0)

  await button("Review & publish").click()
  await modal.getByText("Event / link-created-v2", { exact: true }).waitFor()
  assert.equal(await modal.getByText("Event / link-created-v1", { exact: true }).count(), 0)
  await modal.getByLabel("Release message").fill("Measure confirmed sharing through the copy action")
  await button("Publish to production").click()
  await page.getByText("Published version 1 to production.").waitFor()
  const live = (await read("config")) as { version: number; config: Config }
  assert.equal(live.version, 1)
  assert.equal(live.config.events?.["option-viewed-v1"].source, "server")
  assert.equal(live.config.events?.["link-created-v1"], undefined)
  assert.deepEqual(live.config.events?.["link-created-v2"], {
    event: resolved,
    source: "server",
    where: { outcome: "created", surface: "copy" },
  })
  assert.deepEqual(live.config.flags.find((flag) => flag.key === key)?.experiment?.measurement, {
    exposure: "option-viewed-v1",
    latenessMinutes: 45,
    outcomes: { "link-created": "link-created-v2", "creation-failed": "creation-failed-v1" },
  })

  const auth = (await read("key")) as { key: string }
  const sdk = createClient({ origin, environment: "production", key: auth.key })
  const context = { id: "share-test-member", attributes: { plan: "member_plus" } }
  const evaluation = await sdk.evaluate(context, { keys: [key] })
  assert.equal(evaluation.decisions[key].experiment, "share-v1")
  const rendered = renderedFlags(evaluation, [key])
  const exposure = await sdk.capture(context, { event: viewed, rendered, properties: { enabled: true } })
  assert.deepEqual(exposure.enrolled, ["share-v1"])
  const linkCreated = {
    event: resolved,
    uuid: crypto.randomUUID(),
    properties: { outcome: "created", surface: "copy", private_note: "hidden-raw-property" },
  }
  assert.deepEqual((await sdk.capture(context, linkCreated)).credited, ["share-v1/link-created"])
  assert.equal((await sdk.capture(context, linkCreated)).duplicate, true)

  await delivery.getByRole("button", { name: "Refresh" }).click()
  await delivery.getByText(/No bridge configured/).waitFor()
  await delivery.getByText(/^2 queued · 0 stopped/).waitFor()
  await delivery.getByText(/^3 queued · 0 stopped/).waitFor()
  await activity.getByLabel("Distinct ID").fill(context.id)
  await button("Look up").click()
  await activity.getByRole("heading", { name: viewed }).waitFor()
  await activity.getByRole("heading", { name: resolved }).waitFor()
  await activity
    .getByText(key + " → " + rendered[0].variant + " · served v1 · verified", { exact: true })
    .waitFor()
  await activity.getByText("share-v1/enrollment", { exact: true }).waitFor()
  await activity.getByText("share-v1/link-created", { exact: true }).waitFor()
  assert.equal(await activity.getByText(/server · validated against v1/).count(), 2)
  assert(!(await activity.innerText()).includes("hidden-raw-property"))
  for (const width of [980, 390, 320]) {
    await page.setViewportSize({ width, height: 840 })
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      "Event catalog overflows at " + width,
    )
  }
  for (const action of ["Map events", "Edit option-viewed-v1"]) {
    await button(action).click()
    assert(await modal.evaluate((node) => node.scrollWidth <= node.clientWidth), action + " dialog overflows")
    await modal.getByRole("button", { name: "Close" }).click()
  }
  await activity.getByLabel("Distinct ID").fill("no-events")
  await button("Look up").click()
  await activity.getByText(/No matching events/).waitFor()
  assert.equal(await activity.getByText("share-v1/enrollment").count(), 0)
  await button("Analytics").click()
  const summary = page.locator("section").filter({ hasText: "Product events" })
  await summary.getByText(viewed, { exact: false }).first().waitFor()
  await summary.getByText(resolved, { exact: false }).first().waitFor()
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  assert.deepEqual(errors, [])
  console.log(
    "Verified sharing pilot, draft event edits and mapping, publish, SDK enrollment and conversion, recent activity, queued delivery and narrow layouts.",
  )
} finally {
  await browser.close()
  await runtime.dispose()
}
