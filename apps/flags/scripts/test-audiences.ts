import assert from "node:assert/strict"
import { chromium } from "playwright"
import { local } from "./local.ts"
import { createClient } from "@waystone/server"
import type { Config } from "@waystone/core/types"

const admin = "admin".repeat(12)
const runtime = await local({ admin, secret: "secret".repeat(10), assets: true })
const browser = await chromium.launch()
try {
  const origin = (await runtime.ready).origin
  const base = origin + "/v1/production/"
  const headers = { Authorization: "Bearer " + admin, "Content-Type": "application/json" }
  const config: Config = {
    events: {
      read: { event: "article_opened", source: "server" },
      save: { event: "article_saved", source: "server" },
    },
    segments: {},
    flags: [
      {
        key: "save-position",
        enabled: true,
        fallback: "before",
        variants: [
          { key: "before", weight: 5000, value: false },
          { key: "after", weight: 5000, value: true },
        ],
        rules: [{ name: "Everyone", when: { all: [] } }],
        experiment: {
          id: "save-position-test",
          control: "before",
          windowHours: 1,
          minPerArm: 100,
          primary: { key: "saved", direction: "increase", threshold: 0.01 },
          measurement: { exposure: "read", outcomes: { saved: "save" } },
        },
      },
    ],
  }
  const published = await fetch(base + "config", {
    headers,
    method: "PUT",
    body: JSON.stringify({ version: 0, config, message: "Enable reader test" }),
  })
  assert.equal(published.status, 200, await published.text())
  const { key } = (await (await fetch(base + "key", { headers })).json()) as { key: string }
  const client = createClient({ origin, environment: "production", key })
  const timestamp = Date.now() - 2 * 3_600_000
  const first = { id: "reader-982" }
  const second = { id: "reader-334" }
  for (const context of [first, second])
    await client.capture(context, { event: "article_opened", timestamp, sample: true })
  await client.capture(first, { event: "article_saved", timestamp: timestamp + 1000, sample: true })

  const page = await browser.newPage()
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  page.setDefaultTimeout(8000)
  const button = (name: string) => page.getByRole("button", { name, exact: true })
  const row = (name: string) => page.getByRole("article", { name, exact: true })
  await page.goto(origin)
  await page.getByLabel("Admin token").fill(admin)
  await button("Sign in").click()
  await button("Audiences").click()
  await page.getByText("No audiences yet").waitFor()
  await button("New audience").click()
  await page.getByLabel("Audience key").fill("repeat-readers")
  await page.getByLabel("Event name").fill("article_opened")
  await page.getByLabel("Minimum events").fill("1")
  await button("Create audience").click()
  await row("repeat-readers@1").getByText("0 members").waitFor()
  await client.capture(first, { event: "article_opened" })
  await button("Refresh audiences").click()
  await row("repeat-readers@1").getByText("1 member").waitFor()
  await button("Freeze").click()
  await button("Create snapshot").click()
  await row("repeat-readers@2").getByText("1 member").waitFor()
  await row("repeat-readers@2").getByRole("button", { name: "Add segment" }).click()
  await page.getByText(/Added repeat-readers-v2 to the draft/).waitFor()
  await button("New audience").click()
  await page.getByLabel("Membership").selectOption("static")
  await page.getByLabel("Audience key").fill("reader-list")
  await page.getByLabel("User IDs").fill(first.id + "\n" + second.id)
  await button("Create audience").click()
  await row("reader-list@1").getByText("2 members").waitFor()
  await page.getByLabel("Preview audience").selectOption("reader-list@1")
  await page.getByRole("combobox", { name: "Experiment", exact: true }).selectOption("save-position-test")
  await button("Compare draft").click()
  await page.getByText("0 of 2 sampled users affected").waitFor()
  assert.equal(await page.getByLabel("saved control").getAttribute("placeholder"), "50")
  await page.getByLabel("saved challenger").fill("65")
  await button("Estimate traffic").click()
  await page.getByText(/mature units per arm/).waitFor()
  await page.getByText(/days at the sampled rate/).waitFor()
  assert(!(await page.locator("body").innerText()).includes(first.id))
  for (const width of [980, 390, 320]) {
    await page.setViewportSize({ width, height: 840 })
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      "Audience page overflows at " + width,
    )
  }
  await button("New audience").click()
  const dialog = page.getByRole("dialog")
  assert(
    await dialog.evaluate((node) => node.scrollWidth <= node.clientWidth),
    "New audience dialog overflows",
  )
  await button("Cancel").click()
  assert.deepEqual(errors, [])
  console.log(
    "Verified imports, event cohorts, snapshots, draft segments, sampled release previews, baselines and planning at desktop and phone widths.",
  )
} finally {
  await browser.close()
  await runtime.dispose()
}
