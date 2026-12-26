import assert from "node:assert/strict"
import { test } from "node:test"
import { randomUUID } from "node:crypto"
import { fileURLToPath } from "node:url"
import { createClient } from "@waystone/server"
import { createBrowserClient } from "@waystone/browser"
import { sampleConfig, sampleContext } from "@waystone/core/sample"

test("consent, identity authority and erasure in the application and product outbox", async (t) => {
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
  const warehouse = "0".repeat(32) + "_lake"
  let flags, product
  try {
    change("flags")
    const { local } = await import("../apps/flags/scripts/local.ts")
    const bridgeOrigin = "https://ingest.invalid"
    flags = await local({
      product: true,
      warehouse,
      sources: JSON.stringify({
        [name]: { identities: { kind: "lake-identities", warehouse, token: "local-only-sql-token" } },
      }),
      admin: owner,
      secret: randomUUID(),
      bridges: { [name]: { origin: bridgeOrigin, key: project.bridgeKey, erasureKey: project.erasureKey } },
      outboundService: {
        type: "fetcher",
        handler: async (req) => {
          assert.equal(new URL(req.url).origin, "https://api.sql.cloudflarestorage.com")
          const { query } = await req.json()
          assert.match(query, /product.changes_v1/)
          const { results: rows } = await product
            .prepare(query.replaceAll("product.changes_v1", "changes_v1"))
            .all()
          return Response.json({ success: true, result: { rows } })
        },
      },
    })
    const { origin } = await flags.ready
    const db = await flags.getD1Database("DB")
    product = await flags.getD1Database("PRODUCT_DB")
    const run = (sql) => product.prepare(sql).run()
    const claim = (id) =>
      product.prepare("SELECT owner FROM identity_claims WHERE member=?").bind(id).first("owner")
    const permission = (id) =>
      product
        .prepare("SELECT permission FROM consent_fences WHERE subject=? AND purpose='analytics'")
        .bind(id)
        .first("permission")
    const fields = [
      "project_id",
      "tenant_id",
      "kind",
      "logical_id",
      "distinct_id",
      "person_id",
      "denied",
      "denial_reason",
      "version",
      "at_ms",
      "payload_json",
    ]
    await run(
      `CREATE VIEW changes_v1 AS SELECT seq,${fields.map((k) => "json_extract(body,'$." + k + "') AS " + k).join(",")} FROM append_log WHERE lane='changes_v1'`,
    )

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
        assert.equal(await permission(unit), "withdraw")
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
        assert.equal(await permission(unit), "grant")
        assert.equal(
          await product
            .prepare("SELECT revision FROM consent_fences WHERE subject=? AND purpose='flags'")
            .bind(unit)
            .first("revision"),
          2,
        )
        assert.equal(await server.expose(study, ctx, d), true)
        await server.setConsent(unit, false)
        assert.equal(await server.track(d.experiment, "task-completed", unit), false)
        await server.setConsent(unit, true)
        assert.equal(await server.track(d.experiment, "task-completed", unit), true)
      },
    )
    await t.test("traits wait for ingestion, and a conflicting link moves nobody's device", async () => {
      await server.capture({ id: alias }, { event: "Before login", sample: true })
      await server.identify(ctx, { anonymousId: alias, set: { plan: "pro" } })
      await server.identify({ id: "bob" }, { set: { plan: "free" } })
      assert.equal((await server.context({ id: unit })).attributes.plan, undefined)
      assert.deepEqual((await flush()).lanes, [])
      assert.equal((await server.context({ id: unit })).attributes.plan, "pro")
      assert.equal((await server.context({ id: "bob" })).attributes.plan, "free")
      // Bob claims a device that already belongs to the first account. The
      // claim loses. What Bob's own session said about Bob still applies.
      await server.identify({ id: "bob" }, { anonymousId: alias, set: { plan: "starter" } })
      assert.equal((await server.context({ id: "bob" })).attributes.plan, "free")
      assert.deepEqual((await flush()).lanes, [])
      assert.equal((await server.context({ id: "bob" })).attributes.plan, "starter")
      assert.equal((await server.context({ id: alias })).attributes.plan, undefined)
      assert.equal(await claim(alias), unit)
    })
    await t.test("operational erasure is scoped, retryable and idempotent", async () => {
      const op = { op: "erase", id: unit, confirmed: true }
      const status = { op: "status", id: unit }
      await call("privacy", op, 401, key)
      await call("privacy", { ...op, confirmed: false }, 400)
      await call("privacy", { ...op, scope: "historical" }, 409)
      assert.equal((await call("privacy", status)).erasure, null)
      // An ambiguous failure keeps the safety block. A definitive rejection
      // must release it, even if the first attempt could not reach ingestion.
      await run("ALTER TABLE identity_claims RENAME TO paused")
      await call("privacy", { ...op, id: alias }, 503)
      assert.equal(await count("erasures"), 1)
      await run("ALTER TABLE paused RENAME TO identity_claims")
      await call("privacy", { ...op, id: alias }, 409)
      assert.equal(await count("erasures"), 0)
      await call("privacy", op, 401, project.bridgeKey)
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
      await run("CREATE TRIGGER offline BEFORE DELETE ON profiles BEGIN SELECT RAISE(ABORT,'offline'); END")
      await call("privacy", op, 503)
      assert.equal((await call("privacy", status)).erasure.operational, null)
      await call("privacy", { ...op, op: "reconcile" }, 409)
      assert.equal(await permission(alias), "erase")
      await run("DROP TRIGGER offline")
      const completed = await call("privacy", op)
      assert.equal(completed.erasure.scope, "operational")
      assert(completed.erasure.operational)
      assert.equal(completed.erasure.reconciled, null)
      assert.deepEqual(await call("privacy", { ...op, scope: "operational" }), completed)
      assert.deepEqual(await call("privacy", status), completed)
      assert.equal(await claim(alias), null)
      assert.equal(
        await product.prepare("SELECT traits FROM profiles WHERE subject=?").bind(unit).first("traits"),
        null,
      )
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
    await flags?.dispose()
  }
})
