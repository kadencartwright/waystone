import { Effect } from "effect"
import { describe, expect, it, vi } from "vitest"
import { createBrowserClient, type WaymarkIdentity } from "@waystone/browser"
import { createClient, observeLegacyFlag, renderedFlags, type Evaluation } from "@waystone/server"
import { make, Waystone } from "@waystone/server/effect"

const settings = { origin: "https://flags.example", key: "fs_private", environment: "production" }
const subject = { id: "acct-1" }
const evaluation: Evaluation = {
  version: 31,
  decisions: {
    layout: {
      variant: "control",
      value: false,
      rule: "eligible",
      experiment: "layout-v2",
      reason: "rule",
      unit: "acct-1",
    },
    fallback: { variant: "control", value: false, reason: "disabled" },
    badge: { variant: "blue", value: "blue", reason: "rule", rule: "staff" },
  },
}
function receipt(uuid: string) {
  return { uuid, enrolled: [], credited: [], duplicate: false, warnings: [] }
}

describe("Unified collection", () => {
  it("captures only explicitly rendered assignments, including assigned false; drops fallbacks and private fields", async () => {
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      expect(String(url)).toBe(settings.origin + "/v1/production/capture")
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fs_private")
      const body = JSON.parse(String(init?.body))
      expect(body).toEqual({
        context: subject,
        event: "layout_seen",
        properties: { article: "123" },
        uuid: "stable-order",
        sample: true,
        rendered: [{ key: "layout", variant: "control", version: 31 }],
      })
      return Response.json(receipt(body.uuid))
    })
    const sdk = createClient({ ...settings, fetch: fetcher })
    const rendered = renderedFlags(evaluation, ["layout", "layout", "fallback", "unknown", "toString"])
    expect(fetcher).not.toHaveBeenCalled()
    expect(
      await sdk.capture(subject, {
        event: "layout_seen",
        uuid: "stable-order",
        properties: { article: "123" },
        rendered,
        sample: true,
      }),
    ).toEqual(receipt("stable-order"))
    expect(fetcher).toHaveBeenCalledOnce()
  })

  it("links identities from trusted code and binds materialized attributes to that account", async () => {
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const body = JSON.parse(String(init?.body))
      if (String(url).endsWith("/context")) {
        expect(body).toEqual({ context: subject })
        return Response.json({ context: { ...subject, attributes: { reader: true } } })
      }
      expect(body).toEqual({
        context: subject,
        event: "$identify",
        uuid: expect.any(String),
        properties: { $anon_distinct_id: "anon", $set: { plan: "pro" }, $set_once: { campaign: "fall" } },
      })
      return Response.json(receipt(body.uuid))
    })
    const sdk = createClient({ ...settings, fetch: fetcher })
    const result = await sdk.identify(subject, {
      anonymousId: "anon",
      set: { plan: "pro" },
      setOnce: { campaign: "fall" },
    })
    expect(result.uuid).toMatch(/^[0-9a-f-]{36}$/)
    expect(await sdk.context(subject)).toEqual({ ...subject, attributes: { reader: true } })
    fetcher.mockResolvedValueOnce(Response.json({ context: { id: "acct-2" } }))
    await expect(sdk.context(subject)).rejects.toThrow("another subject")
  })

  it("maps legacy booleans per key only as observations and marks code defaults", () => {
    const map = { sharing: { true: "control", false: "test" }, email: { true: "test", false: "control" } }
    expect(observeLegacyFlag("sharing", true, map)).toEqual({
      key: "sharing",
      source: "legacy",
      value: true,
      reason: "observed",
      variant: "control",
    })
    expect(observeLegacyFlag("email", true, map).variant).toBe("test")
    expect(observeLegacyFlag("email", false, map).variant).toBe("control")
    expect(observeLegacyFlag("email", "blue", map).variant).toBe("blue")
    expect(observeLegacyFlag("email", false, map, true)).toEqual({
      key: "email",
      source: "legacy",
      value: false,
      reason: "fallback",
    })
    expect(observeLegacyFlag("email", undefined, map)).not.toHaveProperty("variant")
    expect(observeLegacyFlag("other", false, map).reason).toBe("unmapped")
  })

  it("keeps Effect operations lazy and rejects mismatched receipts on the typed channel", async () => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json(receipt("wrong")))
    const sdk = await Effect.runPromise(make({ ...settings, fetch: fetcher }))
    const op = sdk.capture(subject, { event: "purchase", uuid: "order-123" })
    expect(fetcher).not.toHaveBeenCalled()
    expect(await Effect.runPromise(Effect.flip(op))).toMatchObject({
      operation: "capture",
      _tag: "FlagstoneRequestError",
    })
    fetcher.mockResolvedValueOnce(Response.json({ error: "not allowed" }, { status: 403 }))
    const identify = Waystone.use((service) => service.identify(subject))
    expect(
      await Effect.runPromise(
        identify.pipe(Effect.provide(Waystone.layer({ ...settings, fetch: fetcher })), Effect.flip),
      ),
    ).toMatchObject({ operation: "identify", status: 403 })
  })
})

function identity() {
  let disabled = false
  const observers = new Set<() => void>()
  const changed = () => observers.forEach((notify) => notify())
  return {
    has_opted_out_capturing: () => disabled,
    opt_in_capturing: () => {
      disabled = false
      changed()
    },
    opt_out_capturing: () => {
      disabled = true
      changed()
    },
    get_session_id: () => (disabled ? null : "tab-42"),
    reset: vi.fn(changed),
    adopt: vi.fn((_id: string) => {
      changed()
      return true
    }),
    onIdentityChange(listener: () => void) {
      observers.add(listener)
      return () => {
        observers.delete(listener)
      }
    },
  } satisfies WaymarkIdentity
}

function browser() {
  const waymark = identity()
  const session = vi.fn(async () => ({ token: "fb1.sealed", expiresAt: Date.now() + 60_000 }))
  const send = vi.fn<typeof fetch>(async (url, init) => {
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fb1.sealed")
    expect(init?.credentials).toBe("omit")
    if (String(url).endsWith("/browser/capture"))
      return Response.json(receipt(JSON.parse(String(init?.body)).uuid))
    return Response.json({
      expiresAt: Date.now() + 60_000,
      version: 31,
      decisions: { layout: { variant: "control", value: false, experiment: "layout-v2" } },
    })
  })
  return {
    sdk: createBrowserClient({
      origin: settings.origin,
      environment: settings.environment,
      waymark,
      session,
      fetch: send,
    }),
    send,
    waymark,
    session,
  }
}

describe("Scoped browser collection", () => {
  it("uses one session and one event without client identity, traits or sample overrides", async () => {
    const { sdk, send } = browser()
    await sdk.start()
    const assigned = sdk.flag("layout", true)
    expect(assigned).toEqual({
      value: false,
      isDefaulted: false,
      rendered: [{ key: "layout", variant: "control", version: 31 }],
    })
    expect(sdk.flag("layout", "")).toEqual({ value: "", isDefaulted: true, rendered: [] })
    expect(sdk.flag("absent", true).rendered).toEqual([])
    const input = {
      event: "read",
      uuid: "evt",
      rendered: assigned.rendered,
      sample: true,
      context: { id: "attacker" },
    }
    expect(await sdk.capture(input)).toEqual(receipt("evt"))
    expect(send).toHaveBeenCalledTimes(2)
    expect(JSON.parse(String(send.mock.calls[1][1]?.body))).toEqual({
      event: "read",
      uuid: "evt",
      rendered: assigned.rendered,
      properties: { $session_id: "tab-42" },
    })
  })

  it("invalidates old assignments after adoption, logout and consent changes even if the same variant returns", async () => {
    const { sdk, waymark, session } = browser()
    await sdk.start()
    const rendered = sdk.rendered(["layout"])
    const original = sdk.decision("layout")!
    sdk.adopt("acct-1")
    expect(waymark.adopt).toHaveBeenCalledWith("acct-1")
    expect(sdk.snapshot()).toBeUndefined()
    await sdk.start()
    expect(await sdk.capture({ event: "read", rendered })).toBe(false)
    expect(await sdk.expose("layout", original)).toBe(false)
    expect(await sdk.capture({ event: "read", rendered: sdk.rendered(["layout"]) })).toBeTruthy()
    sdk.reset()
    expect(waymark.reset).toHaveBeenCalledOnce()
    expect(sdk.snapshot()).toBeUndefined()
    await sdk.start()
    waymark.opt_out_capturing()
    expect(sdk.snapshot()).toBeUndefined()
    await sdk.start()
    expect(sdk.flagValue("layout", true)).toBe(false)
    expect(await sdk.capture({ event: "read" })).toBe(false)
    expect(await sdk.expose("layout", sdk.decision("layout")!)).toBe(false)
    sdk.optIn()
    await sdk.start()
    expect(await sdk.capture({ event: "read" })).toBeTruthy()
    expect(session).toHaveBeenCalledTimes(5)
    sdk.close()
  })

  it("rejects an overlapping refresh after a cross-tab identity change", async () => {
    const { waymark, sdk, session } = browser()
    let resolve!: (v: { token: string; expiresAt: number }) => void
    const promise = new Promise<{ token: string; expiresAt: number }>((done) => {
      resolve = done
    })
    session.mockReturnValueOnce(promise)
    const start = sdk.start()
    waymark.reset()
    resolve({ token: "fb1.prev", expiresAt: Date.now() + 60_000 })
    await expect(start).rejects.toMatchObject({ status: 409 })
    expect(sdk.snapshot()).toBeUndefined()
  })
})
