import assert from "node:assert/strict"
import { test } from "node:test"
import { randomUUID } from "node:crypto"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { createClient } from "@waystone/server"
import { createBrowserClient } from "@waystone/browser"
import { sampleConfig, sampleContext } from "@waystone/core/sample"

test("consent, identity authority and erasure across local Workers", async (t) => {
  const owner = randomUUID()
  const project = {
    id: "consent",
    key: randomUUID(),
    adminKey: randomUUID(),
    bridgeKey: randomUUID(),
    erasureKey: randomUUID(),
    requireSignedIdentity: true,
  }
  const name = project.id
  const change = (dir) => process.chdir(fileURLToPath(new URL("../apps/" + dir + "/", import.meta.url)))
  const cwd = process.cwd()
  const registry = await mkdtemp(join(tmpdir(), "waystone-registry-"))
  const warehouse = "0".repeat(32) + "_lake"
  let flags,
    ingest,
    failPrepare = false,
    failPurge = false
  try {
    change("ingest")
    const { local: collector } = await import("../apps/ingest/tests/local.ts")
    ingest = await collector([project], undefined, registry)
    change("flags")
    const { local } = await import("../apps/flags/scripts/local.ts")
    const bridgeOrigin = "https://ingest.invalid"
    flags = await local({
      registry,
      sources: JSON.stringify({
        [name]: { identities: { kind: "lake-identities", warehouse, token: "local-only-sql-token" } },
      }),
      admin: owner,
      secret: randomUUID(),
      bridges: { [name]: { origin: bridgeOrigin, key: project.bridgeKey, erasureKey: project.erasureKey } },
      outboundService: {
        type: "fetcher",
        handler: async (req) => {
          const body = await req.text()
          if (new URL(req.url).origin === "https://api.sql.cloudflarestorage.com") {
            const rows = await ingest.lake.query(JSON.parse(body).query)
            return Response.json({ success: true, result: { rows } })
          }
          assert.equal(new URL(req.url).origin, bridgeOrigin)
          if (failPrepare && JSON.parse(body).op === "prepare") throw Error("simulated outage")
          if (failPurge && JSON.parse(body).op === "purge") throw Error("simulated outage")
          return ingest.mf.dispatchFetch(req.url, {
            headers: Object.fromEntries(req.headers),
            method: req.method,
            body,
          })
        },
      },
    })
    const { origin } = await flags.ready
    const db = await flags.getD1Database("DB")
    const app = "https://app.example"
    const call = async (path, body, expected = 200, key = owner) => {
      const res = await fetch(origin + "/v1/" + name + "/" + path, {
        method: body === undefined ? "GET" : path === "config" ? "PUT" : "POST",
        body: JSON.stringify(body),
        headers: { Authorization: "Bearer " + key, "Content-Type": "application/json", Origin: app },
      })
      const data = await res.json()
      assert.equal(res.status, expected, JSON.stringify(data))
      return data
    }
    const key = (await call("key")).key
    const server = createClient({ origin, environment: name, key })
    const flagsConfig = structuredClone(sampleConfig)
    flagsConfig.segments.professional = { path: "attributes.plan", op: "eq", value: "pro" }
    flagsConfig.analytics = { sampleRate: 10000, retentionDays: 2 }
    flagsConfig.flags[1].browser = true
    await call("config", { config: flagsConfig, version: 0, message: "Consent test" })
    const flush = () => call("exports", { op: "flush" })
    const ctx = { ...sampleContext, attributes: { ...sampleContext.attributes, is_internal: true } }
    const alias = "anonymous-device-7"
    const study = "search-layout"
    const unit = ctx.id
    const count = async (table) =>
      db
        .prepare("SELECT count(*) n FROM " + table + " WHERE env=?")
        .bind(name)
        .first("n")
    const session = (allowEvents) => server.browserSession(ctx, { origin: app, keys: [study], allowEvents })

    await t.test(
      "read-only and opted-out reads never record, including with a writable session",
      async () => {
        const browser = createBrowserClient({
          origin,
          environment: name,
          session: () => session(true),
          fetch: (url, init) => fetch(url, { ...init, headers: { ...init.headers, Origin: app } }),
        })
        await call("browser", { allowEvents: true }, 200, (await session(false)).token)
        await server.evaluate(ctx, { allowEvents: false })
        assert.equal(await count("evaluations"), 0)
        await browser.start()
        assert.equal(await count("evaluations"), 1)
        browser.optOut()
        await browser.start()
        await browser.refresh()
        assert(browser.decision(study))
        assert.equal(await browser.expose(study, browser.decision(study)), false)
        assert.equal(await browser.capture({ event: "Seen" }), false)
        assert.equal(await count("evaluations"), 1)
        assert.equal(await count("enrollments"), 0)
        browser.optIn()
        await browser.start()
        assert.equal(await count("evaluations"), 2)
        const before = globalThis.location
        try {
          globalThis.location = new URL(app + "/content?secret=private#anchor")
          await browser.capture({ event: "Seen", properties: { $host: "spoofed", is_internal: false } })
        } finally {
          if (before) globalThis.location = before
          else delete globalThis.location
        }
        const event = JSON.parse(
          await db
            .prepare("SELECT payload FROM exports WHERE env=? AND lane='batch'")
            .bind(name)
            .first("payload"),
        )
        assert.deepEqual(event.properties, {
          $host: "app.example",
          is_internal: true,
          $pathname: "/content",
        })
        browser.close()
      },
    )
    await t.test(
      "server withdrawal blocks measurement from old tokens and manual enrollment, allowing essential reads",
      async () => {
        const token = (await session(true)).token
        const history = await count("evaluations")
        const before = await count("capture_receipts")
        assert.equal(await server.setConsent(unit, false), false)
        const direct = () => ingest.send({ event: "Direct", distinct_id: unit }, project)
        assert.equal((await direct()).status, 422)
        const d = (await server.evaluate(ctx)).decisions[study]
        const visible = (await call("browser", {}, 200, token)).decisions[study]
        assert.equal(visible.variant, d.variant)
        assert.equal(await count("evaluations"), history)
        assert.equal(await server.expose(study, ctx, d), false)
        await call("browser/capture", { event: "Seen", uuid: "disallowed" }, 403, token)
        await assert.rejects(server.capture(ctx, { event: "Seen" }), { status: 403 })
        assert.equal(await count("enrollments"), 0)
        assert.equal(await count("capture_receipts"), before)
        await call("consent", { id: unit, allowEvents: true }, 401, token)
        await server.setConsent(unit, true)
        assert.equal((await direct()).status, 200)
        const late = await ingest.mf.dispatchFetch(bridgeOrigin + "/internal/" + name + "/consent", {
          method: "POST",
          headers: { Authorization: "Bearer " + project.erasureKey, "Content-Type": "application/json" },
          body: JSON.stringify({ id: unit, allowEvents: false, revision: 1 }),
        })
        assert.equal(late.status, 409)
        assert.equal((await direct()).status, 200)
        assert.equal(await server.expose(study, ctx, d), true)
        await server.setConsent(unit, false)
        assert.equal(await server.track(d.experiment, "task-completed", unit), false)
        await server.setConsent(unit, true)
        assert.equal(await server.track(d.experiment, "task-completed", unit), true)
      },
    )
    await t.test(
      "traits wait for ingestion, and a conflicting link moves nobody's device",
      async () => {
        await server.capture({ id: alias }, { event: "Before login", sample: true })
        await server.identify(ctx, { anonymousId: alias, set: { plan: "pro" } })
        await server.identify({ id: "bob" }, { set: { plan: "free" } })
        assert.equal((await server.context({ id: unit })).attributes.plan, undefined)
        assert.deepEqual((await flush()).lanes, [])
        assert.equal((await server.context({ id: unit })).attributes.plan, "pro")
        assert.equal((await server.context({ id: "bob" })).attributes.plan, "free")
        await ingest.fold(project)
        // Bob claims a device that already belongs to the first account. The
        // claim loses. What Bob's own session said about Bob still applies.
        await server.identify({ id: "bob" }, { anonymousId: alias, set: { plan: "starter" } })
        assert.equal((await server.context({ id: "bob" })).attributes.plan, "free")
        assert.deepEqual((await flush()).lanes, [])
        assert.equal((await server.context({ id: "bob" })).attributes.plan, "starter")
        assert.equal((await server.context({ id: alias })).attributes.plan, undefined)
        await ingest.fold(project)
        assert.equal((await ingest.admin("resolve", project, "bob")).properties.plan, "starter")
        assert.equal((await ingest.admin("resolve", project, alias)).person_id, unit)
      },
    )
    await t.test("operational erasure is scoped, retryable and idempotent", async () => {
      const op = { op: "erase", id: unit, confirmed: true }
      const status = { op: "status", id: unit }
      await call("privacy", op, 401, key)
      await call("privacy", { ...op, confirmed: false }, 400)
      await call("privacy", { ...op, scope: "historical" }, 409)
      assert.equal((await call("privacy", status)).erasure, null)
      // An ambiguous failure keeps the safety block. A definitive rejection
      // must release it, even if the first attempt could not reach ingestion.
      failPrepare = true
      await call("privacy", { ...op, id: alias }, 503)
      assert.equal(await count("erasures"), 1)
      failPrepare = false
      await call("privacy", { ...op, id: alias }, 409)
      assert.equal(await count("erasures"), 0)
      const forbidden = await ingest.mf.dispatchFetch(
        "https://ingest.invalid/internal/" + name + "/erasure",
        {
          method: "POST",
          headers: { Authorization: "Bearer " + project.bridgeKey, "Content-Type": "application/json" },
          body: JSON.stringify({ op: "prepare", id: unit }),
        },
      )
      assert.equal(forbidden.status, 403)
      await call("studio", { op: "refresh", name: "events" })
      await call("studio", { op: "refresh", name: "identities" })
      await call("studio", {
        op: "model",
        name: "rollup",
        sql: "SELECT user_id,count(*) AS n FROM events GROUP BY user_id",
        everyMinutes: 5,
        expected: 0,
      })
      await call("studio", {
        op: "save",
        query: {
          name: "report",
          title: "Check erasure",
          sql: "SELECT user_id FROM rollup",
          params: {},
          chart: "table",
          ttlSeconds: 120,
        },
        expected: 0,
      })
      const report = async () =>
        (await call("studio", { op: "run", name: "report", version: 1, values: {} })).rows.map(
          (row) => row.user_id,
        )
      assert((await report()).includes(unit))
      assert(!(await report()).includes(alias))
      const beforeLogin = await call("studio", {
        op: "preview",
        query: {
          name: "prior",
          title: "Before",
          sql: "SELECT user_id FROM events WHERE event='Before login'",
          chart: "table",
          params: {},
          ttlSeconds: 0,
        },
        values: {},
      })
      assert.deepEqual(beforeLogin.rows, [{ user_id: unit }])
      await server.capture(ctx, { event: "Queued" })
      failPurge = true
      await call("privacy", op, 503)
      assert.equal((await call("privacy", status)).erasure.operational, null)
      await call("privacy", { ...op, op: "reconcile" }, 409)
      assert.equal((await ingest.send({ event: "Replay", distinct_id: alias }, project)).status, 422)
      failPurge = false
      const completed = await call("privacy", op)
      assert.equal(completed.erasure.scope, "operational")
      assert(completed.erasure.operational)
      assert.equal(completed.erasure.reconciled, null)
      assert.deepEqual(await call("privacy", { ...op, scope: "operational" }), completed)
      assert.deepEqual(await call("privacy", status), completed)
      assert.equal((await ingest.admin("resolve", project, alias)).person_id, alias)
      assert.deepEqual((await ingest.admin("resolve", project, unit)).properties, {})
      assert.equal((await server.context({ id: unit })).attributes.plan, undefined)
      assert.equal((await server.context({ id: "bob" })).attributes.plan, "starter")
      const remaining = await report()
      assert(!remaining.includes(unit))
      assert(!remaining.includes(alias))
      assert(remaining.includes("bob"))
      assert.equal(await count("enrollments"), 0)
      assert.equal(await count("evaluations"), 0)
      assert.equal(await count("audience_samples"), 0)
      for (const id of [unit, alias]) {
        assert.deepEqual((await call("journey", { id })).events, [])
        await assert.rejects(server.setConsent(id, true), { status: 409 })
        await assert.rejects(server.capture({ id }, { event: "Replay" }), { status: 403 })
      }
      await assert.rejects(server.identify({ id: "another" }, { anonymousId: alias }), { status: 403 })
      await call("privacy", { ...op, op: "reconcile" }, 409)
      assert.deepEqual(await call("privacy", status), completed)
    })
  } finally {
    process.chdir(cwd)
    await Promise.all([flags?.dispose(), ingest?.dispose()])
    await rm(registry, { recursive: true, force: true })
  }
})
