import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { build } from "esbuild"
import { chromium } from "playwright"
import type { BrowserClient, BrowserEvaluation, WaymarkIdentity } from "@waystone/browser"
import { sampleConfig, sampleContext } from "@waystone/core/sample"
import { createClient, type BrowserSession } from "@waystone/server"
import { local } from "./local.ts"

// Playwright serves only the example application and its authenticated session endpoint.
// Chromium sends cross-origin OPTIONS and POST requests directly to the real workerd isolate.
const admin = "test-browser-admin".repeat(3)
const secret = "test-browser-secret".repeat(3)
const runtime = await local({ admin, secret })
const browser = await chromium.launch().catch(async (error) => {
  await runtime.dispose()
  throw error
})

declare global {
  interface Window {
    waymark: WaymarkIdentity
    fixture: {
      flags: BrowserClient
      updates: number[]
      preview: (grant: BrowserSession) => Promise<{ days: number; capture: false | object; rendered: number }>
      unsubscribe: () => void
      openFeature: () => Promise<{ value: number; variant?: string }>
    }
  }
}

try {
  const origin = (await runtime.ready).origin
  const app = origin === "http://127.0.0.1:8765" ? "http://127.0.0.1:8766" : "http://127.0.0.1:8765"
  const endpoint = origin + "/v1/web/"
  const headers = { Authorization: "Bearer " + admin, "Content-Type": "application/json" }
  const config = structuredClone(sampleConfig)
  const offer = config.flags.find((flag) => flag.key === "checkout-offer")!
  offer.browser = true
  config.flags.find((flag) => flag.key === "search-layout")!.browser = true
  // Public but outside the session's allowlist. "command-menu" is allowed but private.
  config.flags.push({
    key: "unrelated",
    enabled: true,
    browser: true,
    fallback: "base",
    variants: [{ key: "base", weight: 10000, value: "other-audience-only" }],
    rules: [{ name: "Everyone", when: { all: [] } }],
  })
  async function publish(version: number, target = endpoint) {
    const response = await fetch(target + "config", {
      method: "PUT",
      headers,
      body: JSON.stringify({ version, config, message: "Browser test " + (version + 1) }),
    })
    assert.equal(response.status, 200, await response.text())
  }
  await publish(0)
  const { key } = (await (await fetch(endpoint + "key", { headers })).json()) as { key: string }
  const server = createClient({ origin, environment: "web", key })
  function assertPublic(body: string) {
    for (const marker of [
      key,
      admin,
      secret,
      sampleContext.id,
      "studio-18",
      "other-audience-only",
      "Pro teams",
    ]) {
      assert(!body.includes(marker), "A private server value leaked into the browser")
    }
  }

  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(),
      contents: `
        import { createBrowserClient } from "@waystone/browser"
        import { FlagstoneWebProvider } from "@waystone/browser/openfeature"
        import { OpenFeature } from "@openfeature/web-sdk"

        const options = {
          origin: ${JSON.stringify(origin)}, environment: "web",
          waymark: window.waymark,
          session: async () => {
            const response = await fetch("/session", { method: "POST" })
            if (!response.ok) throw new Error("Unable to start browser session")
            return response.json()
          },
        }
        const flags = createBrowserClient(options)
        const updates = []
        window.fixture = {
          flags, updates,
          unsubscribe: flags.subscribe(result => updates.push(result.version)),
          async preview(grant) {
            const testing = createBrowserClient({ ...options, environment: "local", session: async () => grant })
            try {
              await testing.start()
              return {
                days: testing.variableValue("trial-days", 0),
                rendered: testing.rendered(["checkout-offer"]).length,
                capture: await testing.capture({ event: "preview" }),
              }
            } finally {
              testing.close()
            }
          },
          async openFeature() {
            await OpenFeature.setProviderAndWait(new FlagstoneWebProvider(options))
            const client = OpenFeature.getClient()
            const { value, variant } = client.getNumberDetails("variable:trial-days", 0)
            await OpenFeature.clearProviders()
            return { value, variant }
          },
        }
      `,
    },
    bundle: true,
    write: false,
    format: "iife",
    target: "es2023",
    platform: "browser",
  })
  const script = bundle.outputFiles[0].text
  const waymark = await readFile("../../packages/alchemy-product/test/compat/waymark.js", "utf8")
  assertPublic(script)

  const page = await browser.newPage()
  page.setDefaultTimeout(8000)
  const problems: string[] = []
  // Chromium treats the Playwright-fulfilled app as a public origin. Permit this
  // origin to reach loopback while keeping normal CORS checks enabled.
  await page.context().grantPermissions(["local-network-access"], { origin: app })
  page.on("pageerror", (error) => problems.push(error.message))
  const cdp = await page.context().newCDPSession(page)
  await cdp.send("Network.enable")
  const preflights: string[] = []
  cdp.on("Network.requestWillBeSent", ({ request }) => {
    if (request.method === "OPTIONS") preflights.push(request.url)
  })
  let issued = 0
  await page.context().addCookies([{ name: "example-login", value: "signed-in", url: app, httpOnly: true }])
  await page.route(app + "/**", async (route) => {
    const request = route.request()
    if (request.url() === app + "/")
      return route.fulfill({
        contentType: "text/html",
        body: '<!doctype html><script src="/waymark.js" data-key="demo-key"></script><script src="/app.js"></script>',
      })
    if (request.url() === app + "/waymark.js")
      return route.fulfill({ contentType: "text/javascript", body: waymark })
    if (request.url() === app + "/app.js")
      return route.fulfill({ contentType: "text/javascript", body: script })
    if (
      request.url() === app + "/session" &&
      request.method() === "POST" &&
      (await request.headerValue("cookie")) === "example-login=signed-in"
    ) {
      // Use the authenticated user's context and allowed keys from this backend fixture.
      const session = await server.browserSession(sampleContext, {
        origin: app,
        keys: ["checkout-offer", "search-layout", "command-menu"],
        allowEvents: true,
      })
      issued++
      assertPublic(JSON.stringify(session))
      return route.fulfill({ json: session, headers: { "Cache-Control": "private, no-store" } })
    }
    return route.fulfill({ status: 404 })
  })
  await page.goto(app)
  assert.equal(await page.evaluate(() => window.fixture.flags.variableValue("trial-days", 99)), 99)
  const [response, versions] = await Promise.all([
    page.waitForResponse((r) => r.url() === endpoint + "browser" && r.request().method() === "POST"),
    page.evaluate(() => {
      const { flags } = window.fixture
      return Promise.all([flags.start(), flags.refresh()])
    }),
  ])
  assert.deepEqual(versions, [1, 1])
  assert.equal(response.status(), 200)
  assert(preflights.includes(endpoint + "browser"), "Chromium should issue a CORS preflight")
  assert.equal(await response.request().headerValue("origin"), app)
  assert.equal(await response.request().headerValue("cookie"), null)
  assert.match((await response.request().headerValue("authorization")) ?? "", /^Bearer fb1\./)
  assert.equal(await response.headerValue("access-control-allow-origin"), app)
  assert.equal(issued, 1)
  const body = await response.text()
  assertPublic(body)
  assert(!body.includes("Try 30 days"), "Unassigned variant values leaked")
  const evaluation = JSON.parse(body) as BrowserEvaluation
  assert.deepEqual(Object.keys(evaluation.decisions).sort(), ["checkout-offer", "search-layout"])
  assert.deepEqual(Object.keys(evaluation.decisions["search-layout"]).sort(), [
    "experiment",
    "value",
    "variant",
  ])
  assert.deepEqual(Object.keys(evaluation.decisions["checkout-offer"]).sort(), [
    "value",
    "variableKeys",
    "variant",
  ])
  assert.deepEqual(
    await page.evaluate(async () => {
      const { flags } = window.fixture
      const assignment = flags.decision("search-layout")!
      return {
        days: flags.variableValue("trial-days", 0),
        exposed: await flags.expose("search-layout", assignment),
        recorded: await flags.track("search-layout", assignment, "task-completed"),
        duplicate: await flags.track("search-layout", assignment, "task-completed"),
      }
    }),
    { days: 7, exposed: true, recorded: true, duplicate: false },
  )
  const observed = await page.evaluate(async () => {
    const { flags } = window.fixture
    const rendered = flags.rendered(["checkout-offer", "unrelated"])
    const event = { event: "offer_seen", uuid: "browser-test-1", rendered }
    const first = await flags.capture(event)
    const second = await flags.capture(event)
    return { rendered, first: first && first.uuid, duplicate: second && second.duplicate }
  })
  assert.deepEqual(observed, {
    rendered: [{ key: "checkout-offer", variant: "week", version: 1 }],
    first: "browser-test-1",
    duplicate: true,
  })

  offer.rules = [{ name: "All visitors", when: { all: [] }, variant: "month" }]
  await publish(1)
  assert.deepEqual(
    await page.evaluate(async () => {
      const { flags, updates } = window.fixture
      await flags.refresh()
      await flags.refresh()
      return { updates, days: flags.variableValue("trial-days", 0) }
    }),
    { updates: [1, 2], days: 30 },
  )
  assert.equal(issued, 1)
  assert.deepEqual(await page.evaluate(() => window.fixture.openFeature()), { value: 30, variant: "month" })
  assert.equal(issued, 2)

  // A separately authenticated local profile can override this developer's copy only.
  const previewEndpoint = origin + "/v1/local/"
  await publish(0, previewEndpoint)
  const developmentKey = (await (await fetch(previewEndpoint + "key", { headers })).json()) as { key: string }
  const previewServer = createClient({
    origin,
    environment: "local",
    key: developmentKey.key,
    developmentOverrides: { subject: sampleContext.id, variants: { "checkout-offer": "week" } },
  })
  const grant = await previewServer.browserSession(sampleContext, { origin: app, keys: ["checkout-offer"] })
  assertPublic(JSON.stringify(grant))
  assert.deepEqual(await page.evaluate((session) => window.fixture.preview(session), grant), {
    days: 7,
    rendered: 0,
    capture: false,
  })
  assert.equal(await page.evaluate(() => window.fixture.flags.variableValue("trial-days", 0)), 30)
  offer.browser = false
  await publish(2)
  assert.deepEqual(
    await page.evaluate(async () => {
      const { flags, unsubscribe, updates } = window.fixture
      unsubscribe()
      await flags.refresh()
      const days = flags.variableValue("trial-days", 99)
      window.waymark.opt_out_capturing()
      const cleared = flags.snapshot() === undefined
      const captured = await flags.capture({ event: "disabled" })
      flags.close()
      return { updates, days, cleared, captured, closed: flags.snapshot() === undefined }
    }),
    { updates: [1, 2], days: 99, cleared: true, captured: false, closed: true },
  )
  // The browser must receive a readable 401 when a restricted token is used on another origin.
  const wrongOrigin = await server.browserSession(sampleContext, {
    origin: "http://127.0.0.1:8767",
    keys: ["checkout-offer"],
  })
  const rejected = await page.evaluate(
    async ({ endpoint, token }) => {
      const result = await fetch(endpoint + "browser", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: "{}",
      })
      return result.status
    },
    { endpoint, token: wrongOrigin.token },
  )
  assert.equal(rejected, 401)
  assert.deepEqual(problems, [])
  console.log(
    "Browser SDK passed real Chromium CORS, scoped delivery, personal previews, measurements, updates, revocation and OpenFeature.",
  )
} finally {
  await browser.close()
  await runtime.dispose()
}
