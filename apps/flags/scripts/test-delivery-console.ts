import assert from "node:assert/strict"
import { chromium } from "playwright"
import { local } from "./local.ts"
import { createClient } from "@waystone/server"
import { sampleContext } from "@waystone/core/sample"
const admin = "admin".repeat(12)
const runtime = await local({
  assets: true,
  admin,
  secret: "secret".repeat(10),
  webhookHosts: "hooks.example",
})
const browser = await chromium.launch()
try {
  const origin = (await runtime.ready).origin
  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", (err) => errors.push(err.message))
  page.setDefaultTimeout(6000)
  await page.goto(origin)
  const button = (name: string) => page.getByRole("button", { name, exact: true })
  await page.getByLabel("Admin token").fill(admin)
  await button("Sign in").click()
  await button("Load sample as draft").click()
  await button("Variables").click()
  await button("Edit variables for checkout-offer").click()
  await page.getByRole("switch", { name: "Allow browser access" }).click()
  await button("Schema for trial-days").click()
  const schema = page.getByLabel("Schema JSON")
  await schema.fill('{"$defs":{"days":{"maximum":20}},"$ref":"#/$defs/days"}')
  await button("Apply schema").click()
  await button("Save draft").click()
  await page.getByText(/checkout-offer\.month\.trial-days.*20.*maximum/).waitFor()
  await button("Schema for trial-days").click()
  await schema.fill('{"$defs":{"days":{"type":"integer","maximum":30}},"$ref":"#/$defs/days"}')
  await button("Apply schema").click()
  await button("Save draft").click()
  await button("Analytics").click()
  await page.getByLabel("Sample (%)").fill("100")
  await button("Save to draft").click()
  await button("Integrations").click()
  await page.getByLabel("Endpoint URL").fill("https://hooks.example/releases")
  await button("Create webhook").click()
  await page.getByText(/^whsec_/).waitFor()
  await button("Hide secret").click()
  await button("Review & publish").click()
  await page.getByLabel("Release message").fill("Browser analytics")
  await button("Publish to production").click()
  await page.getByText("Published version 1 to production.").waitFor()
  const response = await fetch(origin + "/v1/production/key", {
    headers: { Authorization: "Bearer " + admin },
  })
  const { key } = (await response.json()) as { key: string }
  const client = createClient({ origin, environment: "production", key })
  await client.evaluate(sampleContext)
  await button("Analytics").click()
  await page.getByText("Reach by variant").waitFor()
  await page.getByLabel("Subject ID").fill(sampleContext.id)
  await page.getByLabel("Flag key").fill("checkout-offer")
  await button("Apply filters").click()
  await page.getByText("Pro teams", { exact: true }).waitFor()
  await button("Integrations").click()
  await page.getByText("Queued", { exact: true }).waitFor()
  await page.setViewportSize({ width: 390, height: 840 })
  for (const name of ["Analytics", "Integrations"]) {
    await button(name).click()
    await page.getByRole("heading", { name, exact: true }).waitFor()
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), name + " overflows")
  }
  assert.deepEqual(errors, [])
  console.log(
    "Console verified schema checks, scoped browser access, analytics sampling and lookup, queued webhook and narrow layout.",
  )
} finally {
  await browser.close()
  await runtime.dispose()
}
