import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { createClient, variablesFor } from "@waystone/server"
import { chromium } from "playwright"
import { local } from "./local.ts"

const admin = "test-admin".repeat(5)
const runtime = await local({ assets: true, admin, secret: "test-secret".repeat(5) })
const browser = await chromium.launch().catch(async (error) => {
  await runtime.dispose()
  throw error
})
try {
  const page = await browser.newPage()
  page.setDefaultTimeout(6000)
  const problems: string[] = []
  page.on("pageerror", (e) => problems.push(e.message))
  page.on("console", (m) => {
    if (m.type() === "error") problems.push(m.text())
  })
  const button = (name: string) => page.getByRole("button", { name, exact: true })
  const visible = (text: string) => page.getByText(text, { exact: true }).first().waitFor()
  const publish = async (message: string, version: number) => {
    await button("Review & publish").click()
    await page.getByLabel("Release message").fill(message)
    await button("Publish to production").click()
    await visible("Published version " + version + " to production.")
  }

  await page.goto((await runtime.ready).href)
  await page.getByLabel("Admin token").fill(admin)
  await button("Sign in").click()
  await button("Load sample as draft").click()
  await button("Simulator").click()
  await button("Run simulation").click()
  await visible("compact")
  await page.getByText("Compare release impact").click()
  await button("Compare draft").click()
  await visible("2 of 2 contexts affected (100%)")
  await publish("Initial launch", 1)
  await button("Experiments").click()
  await page.getByText("Plan sample size").click()
  const rates = page.locator('input[type="number"]')
  for (const [i, value] of ["20", "35", "3", "1"].entries()) await rates.nth(i).fill(value)
  await button("Estimate traffic").click()
  await page.getByText(/mature units per arm/).waitFor()
  await page.locator("button").filter({ hasText: "View results" }).first().click()
  await visible("Completed windows")
  await button("Done").click()
  await button("Feature flags").click()
  await page.getByRole("switch", { name: "Enable search-layout" }).click()
  await publish("Pause trial", 2)
  await button("History").click()
  await page.getByText("Initial launch").click()
  await button("Restore as draft").click()
  await publish("Restore initial launch", 3)
  await page.reload()
  await visible("v3")
  await button("Variables").click()
  await visible("checkout-label")
  await page.getByLabel("Search variables").fill("trial-days")
  await visible("checkout-offer")
  await page.getByLabel("Search variables").clear()
  await button("New multivariate flag").click()
  const field = (name: string) => page.getByLabel(name, { exact: true })
  await field("Flag key").fill("join-flow")
  await field("Variant name 2").fill("Intro version")
  await field("headline for a").fill("Join today")
  await button("Add variable").click()
  await field("Variable key 3").fill("steps")
  await field("Variable type 3").selectOption("number")
  await field("steps for a").fill("4")
  await button("Targeting").click()
  await field("Serve").selectOption({ label: "Custom split" })
  for (const [key, weight] of [
    ["control", "0"],
    ["a", "100"],
    ["b", "0"],
  ]) {
    await field("Rule 1 weight for " + key + " (%)").fill(weight)
  }
  await button("Settings").click()
  await field("Variant key 2").fill("guided")
  await button("Save draft").click()
  await visible("join-flow")
  await publish("Launch three named variants", 4)
  const download = page.waitForEvent("download")
  await button("Download TypeScript").click()
  const source = await readFile(await (await download).path(), "utf8")
  assert(source.includes('"steps": number') && !source.includes("Join today"))
  const origin = (await runtime.ready).origin
  const { key } = (await (
    await fetch(origin + "/v1/production/key", { headers: { Authorization: "Bearer " + admin } })
  ).json()) as { key: string }
  const sdk = createClient({ origin, environment: "production", key })
  const served = await sdk.evaluate({ id: "form-test" }, { keys: ["join-flow"] })
  assert.equal(served.decisions["join-flow"].variant, "guided")
  assert.deepEqual(variablesFor(served).allVariables(), { headline: "Join today", featured: true, steps: 4 })
  // Promote the same variables to a measured experiment, then serve one variant.
  await button("Edit variables for join-flow").click()
  await button("Experiment").click()
  await button("Set up experiment").click()
  await page.getByText(/Experiments require one shared split/).waitFor()
  await button("Targeting").click()
  await field("Serve").selectOption({ label: "Weighted split" })
  await button("Experiment").click()
  await button("Set up experiment").click()
  await field("Experiment ID").fill("join-v1")
  await field("Primary event").fill("registered")
  await button("Save draft").click()
  await publish("Test all three offers", 5)
  const trial = await sdk.evaluate({ id: "form-test" }, { fresh: true, keys: ["join-flow"] })
  assert.equal(trial.decisions["join-flow"].experiment, "join-v1")
  assert.equal(await sdk.expose("join-flow", { id: "form-test" }, trial.decisions["join-flow"]), true)
  await button("Edit variables for join-flow").click()
  await button("Experiment").click()
  await page.getByLabel("Variant to keep").selectOption("guided")
  page.once("dialog", (dialog) => dialog.accept())
  await button("End and serve variant").click()
  await button("Save draft").click()
  await publish("Serve the guided experience", 6)
  const chosen = await sdk.evaluate({ id: "another-visitor" }, { fresh: true, keys: ["join-flow"] })
  assert.equal(chosen.decisions["join-flow"].experiment, undefined)
  assert.equal(chosen.decisions["join-flow"].variant, "guided")
  assert.equal(variablesFor(chosen).variableValue("steps", 0), 4)
  assert.equal(await sdk.track("join-v1", "registered", "form-test"), true)
  await button("Feature flags").click()
  await button("Edit command-menu").click()
  const confirm = page.waitForEvent("dialog").then(async (dialog) => {
    const message = dialog.message()
    await dialog.dismiss()
    return message
  })
  await button("Use typed variables").click()
  assert.match(await confirm, /changes the raw payload/)
  assert.equal(await field("Value (JSON) for off").inputValue(), "false")
  await button("Cancel").click()
  await page.setViewportSize({ width: 390, height: 844 })
  for (const name of ["Feature flags", "Variables", "Simulator", "Experiments", "History", "Configuration"]) {
    await button(name).click()
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      name + " overflows on mobile",
    )
  }
  assert.deepEqual(problems, [])
  console.log(
    "Console passed login, simulation, multivariate editing and SDK reads, publication, experiment reports, rollback and mobile layout.",
  )
} finally {
  await browser.close()
  await runtime.dispose()
}
