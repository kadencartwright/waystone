import assert from "node:assert/strict"
import { chromium } from "playwright"
import { local } from "./local.ts"
import { createClient } from "../src/sdk.ts"
const admin = "numeric-admin-".repeat(5)
const runtime = await local({ assets: true, admin, secret: "secret-".repeat(8) })
const { origin } = await runtime.ready
const browser = await chromium.launch().catch(async (error) => {
  await runtime.dispose()
  throw error
})
try {
  const page = await browser.newPage({ locale: "en-US" })
  page.setDefaultTimeout(6000)
  const problems: string[] = []
  page.on("pageerror", (e) => problems.push(e.message))
  page.on("console", (e) => {
    if (e.type() === "error") problems.push(e.text())
  })
  const button = (name: string) => page.getByRole("button", { name, exact: true })
  const field = (name: string) => page.getByLabel(name, { exact: true })
  await page.goto(origin)
  await page.getByLabel("Admin token").fill(admin)
  await button("Sign in").click()
  await button("Experiments").click()
  await button("New experiment").click()
  await field("Flag key").fill("cart")
  await button("Experiment").click()
  await field("Experiment ID").fill("cart-1")
  await field("Primary event").fill("revenue")
  await field("Primary aggregation").selectOption("sum")
  await field("Primary minimum").fill("-100")
  await field("Primary maximum").fill("750.50")
  await field("Currency (optional)").fill("usd")
  await field("Min gain (USD)").fill("1.25")
  await button("Add guardrail").click()
  await field("Guardrail event").fill("latency")
  await field("Guardrail aggregation").selectOption("average")
  await field("Desired direction").nth(1).selectOption("decrease")
  await field("Max harm (units)").fill("10")
  await button("Save draft").click()
  await page.getByText("Plan sample size").first().click()
  await field("Control (USD)").fill("50")
  await field("Challenger (USD)").fill("150")
  await field("Control (mean)").fill("25")
  await field("Challenger (mean)").fill("25")
  await button("Estimate traffic").click()
  await page.getByText(/mature units per arm/).waitFor()
  await button("Review & publish").click()
  await page.getByLabel("Release message").fill("Testing sums")
  await button("Publish to production").click()
  await page.getByText(/Published version 1/).waitFor()
  const { key } = (await (
    await fetch(origin + "/v1/production/key", { headers: { Authorization: "Bearer " + admin } })
  ).json()) as { key: string }
  const sdk = createClient({ origin, environment: "production", key })
  const ctx = { id: "visitor-1" }
  const decision = (await sdk.evaluate(ctx)).decisions.cart
  assert.equal(await sdk.expose("cart", ctx, decision), true)
  assert.equal(await sdk.track("cart-1", "revenue", ctx.id, { value: 145.75, eventId: "x" }), true)
  const db = await runtime.getD1Database("DB")
  await db.prepare("UPDATE enrollments SET enrolled=enrolled-86400").run()
  await button("View results").first().click()
  await page.getByText("Bounded total").waitFor()
  await page
    .getByText(/USD\s*145\.75/)
    .first()
    .waitFor()
  await page.getByText("0 of 1 units clipped").first().waitFor()
  await button("Done").click()
  await button("New experiment").click()
  await button("Experiment").click()
  await field("Reuse primary metric").selectOption("0")
  assert.equal(await field("Primary event").inputValue(), "revenue")
  assert.equal(await field("Min gain (USD)").inputValue(), "1.25")
  await page.setViewportSize({ width: 390, height: 844 })
  assert(await page.locator("dialog").evaluate((d) => d.scrollWidth <= d.clientWidth))
  assert.deepEqual(problems, [])
  console.log("Numeric browser flow passed")
} finally {
  await browser.close()
  await runtime.dispose()
}
