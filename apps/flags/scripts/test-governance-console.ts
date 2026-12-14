import assert from "node:assert/strict"
import { chromium } from "playwright"
import { local } from "./local.ts"

// Run against a disposable local D1, using four different identities.
const admin = "test-governance".repeat(4)
const runtime = await local({ admin, secret: "test-secret".repeat(5), assets: true })
const browser = await chromium.launch().catch(async (error) => {
  await runtime.dispose()
  throw error
})
try {
  const page = await browser.newPage()
  const problems: string[] = []
  page.on("pageerror", (e) => problems.push(e.message))
  page.setDefaultTimeout(6000)
  const button = (name: string) => page.getByRole("button", { name, exact: true })
  const login = async (token: string) => {
    await page.goto((await runtime.ready).href)
    await page.getByLabel("Admin token").fill(token)
    await button("Sign in").click()
    await button("Feature flags").waitFor()
  }
  const view = async (text: string) => page.getByText(text, { exact: true }).first().waitFor()
  const issue = async (role: string) => {
    await page.getByLabel("Member name").fill(role + " test")
    await page.getByLabel("Role", { exact: true }).selectOption(role)
    await button("Issue token").click()
    const secret = await page.getByLabel("New team token").inputValue()
    await button("Done").click()
    return secret
  }
  const width = async () =>
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await login(admin)
  await button("Governance").click()
  await button("Team & access").click()
  await button("Require approval").click()
  await view("Approval required")
  const editor = await issue("editor")
  const reviewer = await issue("reviewer")
  const viewer = await issue("viewer")
  await page.setViewportSize({ width: 390, height: 844 })
  await width()
  await button("Sign out").click()
  await login(editor)
  await button("Load sample as draft").click()
  await button("Request approval").click()
  await page.getByLabel("Release message").fill("Add sample")
  await button("Submit for approval").click()
  await view("Add sample")
  await width()
  await page.getByText("Add sample", { exact: true }).click()
  await button("Withdraw request").waitFor()
  assert.equal(await button("Approve & publish").count(), 0)
  await page.keyboard.press("Escape")
  await button("Sign out").click()
  await login(reviewer)
  assert.equal(await button("New flag").count(), 0)
  await button("Governance").click()
  await page.getByText("Add sample", { exact: true }).click()
  await page.getByLabel("Comment (optional)").fill("Reviewed")
  await button("Approve & publish").click()
  await view("Published version 1 to production.")
  await view("approved")
  await button("Audit log").click()
  await view("release.published")
  await width()
  await button("Sign out").click()
  await login(viewer)
  for (const [section, restricted] of [
    ["Feature flags", "New flag"],
    ["Variables", "New multivariate flag"],
    ["Experiments", "New experiment"],
    ["Configuration", "Edit JSON"],
    ["History", "Restore as draft"],
  ]) {
    await button(section).click()
    if (section === "History") await page.getByText("Add sample", { exact: true }).click()
    assert.equal(await button(restricted).count(), 0)
    await width()
  }
  assert.deepEqual(problems, [])
  console.log(
    "Governance console passed token issuance, protected approval, audit, viewer restrictions and narrow layouts.",
  )
} finally {
  await browser.close()
  await runtime.dispose()
}
