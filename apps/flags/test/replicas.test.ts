import { timingSafeEqual } from "node:crypto"
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest"
import type { Config } from "@waystone/core/types"
import { local } from "../scripts/local.ts"
import { sdkKey, type Env } from "../src/worker/common.ts"
import { profileName } from "@waystone/protocol/traits"

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }))
// Workers have this and Node does not.
Object.assign(crypto.subtle, { timingSafeEqual })
const { default: worker } = await import("../src/worker/index.ts")

// The local runtime has no replicas. Two separate databases stand in for one
// and its primary: the replica stopped receiving changes a while ago.
const owner = "owner".repeat(8)
const origin = "https://app.test"
let primary: Awaited<ReturnType<typeof local>>
let replica: typeof primary
let env: Env
// What the replica was asked, and a way to hold an answer back.
let asked: string[] = []
let before: (table: string) => Promise<unknown> | undefined = () => undefined
const watched = (db: D1Database) => ({
  prepare: (sql: string) => ({
    bind: (...values: unknown[]) => ({
      first: async (column?: string) => {
        const table = /releases|profiles|audience_members/.exec(sql)![0]
        asked.push(table)
        await before(table)
        return db
          .prepare(sql)
          .bind(...values)
          .first(column as string)
      },
    }),
  }),
})
afterEach(() => {
  asked = []
  before = () => undefined
  vi.useRealTimers()
})
beforeAll(async () => {
  const options = { admin: owner, secret: "secret".repeat(8) }
  ;[primary, replica] = await Promise.all([local(options), local(options)])
  const now = (await primary.getD1Database("DB")) as unknown as D1Database
  const behind = (await replica.getD1Database("DB")) as unknown as D1Database
  env = {
    DB: {
      prepare: (sql: string) => now.prepare(sql),
      batch: (list: D1PreparedStatement[]) => now.batch(list),
      withSession: (from: string) => {
        expect(from).toBe("first-unconstrained")
        return watched(behind)
      },
    } as unknown as D1Database,
    ADMIN_TOKEN: owner,
    UNIT_SECRET: options.secret,
    // Evaluating must not wake an object, so only the ID is available.
    PROFILES: {
      idFromName: (name: string) => "object:" + name,
      getByName: () => {
        throw Error("Woke an object")
      },
    },
  }
})
afterAll(() => Promise.all([primary?.dispose(), replica?.dispose()]))

const config = (variant: "old" | "new"): Config => ({
  segments: {},
  flags: [
    {
      key: "layout",
      enabled: true,
      browser: true,
      fallback: "off",
      variants: [
        { key: "off", weight: 0, value: false },
        { key: "on", weight: 10000, value: true },
      ],
      rules: [{ name: variant, when: { path: "attributes.plan", op: "eq", value: variant } }],
    },
  ],
})
const user = { id: "someone" }

async function seed(runtime: typeof primary, name: string, state: "old" | "new") {
  const { audienceSubject } = await import("../src/worker/audienceProjection.ts")
  const db = await runtime.getD1Database("DB")
  const version = state === "old" ? 1 : 2
  await db.batch([
    db
      .prepare(
        "INSERT INTO releases(env,version,config,message,created_at) VALUES(?,?,?,'test','2026-12-16')",
      )
      .bind(name, version, JSON.stringify(config(state))),
    db
      .prepare("INSERT INTO profiles VALUES(?,?,?)")
      .bind("object:" + profileName(name, user.id), version, JSON.stringify({ plan: state })),
    db
      .prepare(
        `INSERT INTO audiences(env,ref,key,version,kind,created_at,expires_at) VALUES(?,?,?,1,'static',0,9e15)`,
      )
      .bind(name, state + "@1", state),
    db
      .prepare("INSERT INTO audience_members(env,ref,subject,expires_at) VALUES(?,?,?,9e15)")
      .bind(name, state + "@1", audienceSubject(env, name, user.id)),
  ])
}

async function call(
  name: string,
  path: string,
  body: unknown,
  token = sdkKey(env, name),
  context?: ExecutionContext,
) {
  const request = new Request(`https://flags.test/v1/${name}/${path}`, {
    method: "POST",
    headers: { Authorization: "Bearer " + token, "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify(body),
  })
  const response = await worker.fetch(request as never, env, context)
  return { status: response.status, body: (await response.json()) as any }
}

it("answers flag checks from a replica, and from the primary on request", async () => {
  const name = "near"
  await seed(primary, name, "new")
  await seed(replica, name, "old")
  // Release, traits and memberships all come from the same place.
  const near = await call(name, "context", { context: user })
  expect(near.body.context.attributes).toEqual({ plan: "old", audiences: ["old@1"] })
  const now = await call(name, "context", { context: user, fresh: true })
  expect(now.body.context.attributes).toEqual({ plan: "new", audiences: ["new@1"] })
  expect((await call(name, "context", { context: user, fresh: 1 })).status).toBe(400)

  expect((await call(name, "evaluate", { context: user })).body).toMatchObject({
    version: 1,
    decisions: { layout: { rule: "old", variant: "on" } },
  })
  expect((await call(name, "evaluate", { context: user, fresh: true })).body).toMatchObject({
    version: 2,
    decisions: { layout: { rule: "new", variant: "on" } },
  })
  const session = await call(name, "sessiontoken", {
    context: user,
    keys: ["layout"],
    origin,
    allowEvents: true,
  })
  expect((await call(name, "browser", {}, session.body.token)).body).toMatchObject({
    version: 1,
    decisions: { layout: { variant: "on" } },
  })
})

it("checks a rendered decision against the primary", async () => {
  const name = "verify"
  await seed(primary, name, "new")
  const shown = { event: "seen", uuid: "seen-1", rendered: [{ key: "layout", variant: "on", version: 2 }] }
  // The replica knows neither the release nor the user. Capture still verifies.
  const { status, body } = await call(name, "capture", { context: user, ...shown })
  expect(status).toBe(200)
  expect(body.warnings).toEqual([])
})

it("fails a check whose traits cannot be read instead of guessing", async () => {
  const name = "broken"
  await seed(replica, name, "old")
  const db = await replica.getD1Database("DB")
  await db.prepare("ALTER TABLE profiles RENAME TO away").run()
  try {
    expect((await call(name, "context", { context: user })).status).toBe(503)
    // A request that brings the trait does not need the stored one.
    const own = { ...user, attributes: { plan: "mine" } }
    expect((await call(name, "context", { context: own })).body.context.attributes.plan).toBe("mine")
  } finally {
    await db.prepare("ALTER TABLE away RENAME TO profiles").run()
  }
})

// A flag check is a new request, and each round trip costs it about 45 ms.
it("asks about the person while the release is still on its way", async () => {
  const name = "together"
  await seed(replica, name, "old")
  await seed(primary, name, "new")
  const session = await call(name, "sessiontoken", {
    context: user,
    keys: ["layout"],
    origin,
    allowEvents: true,
  })
  for (const [path, token] of [["evaluate"], ["context"], ["browser", session.body.token]]) {
    asked = []
    let started = () => {}
    const person = new Promise<void>((resolve) => (started = resolve))
    before = (table) => {
      if (table === "profiles") started()
      return table === "releases" ? person : undefined
    }
    const { status } = await call(name, path, path === "browser" ? {} : { context: user }, token)
    expect([path, status, asked.toSorted()]).toEqual([
      path,
      200,
      ["audience_members", "profiles", "releases"],
    ])
  }
})

async function publish(name: string, version: number, next: Config) {
  const db = await replica.getD1Database("DB")
  await db
    .prepare("INSERT INTO releases(env,version,config,message,created_at) VALUES(?,?,?,'test','2026-12-17')")
    .bind(name, version, JSON.stringify(next))
    .run()
}
const everyone = (): Config => {
  const next = config("old")
  next.flags[0].rules[0].when = { all: [] }
  return next
}

it("neither reads nor waits for what no flag asks about", async () => {
  const name = "needless"
  await publish(name, 1, everyone())
  // The release is not known yet, so the reads start. They never finish.
  before = (table) => (table === "releases" ? undefined : new Promise(() => {}))
  expect((await call(name, "evaluate", { context: user })).body.decisions.layout.variant).toBe("on")
  asked = []
  expect((await call(name, "evaluate", { context: user })).body.decisions.layout.variant).toBe("on")
  expect(asked).toEqual([])
  // Local evaluation may use a newer release, so it always gets memberships.
  before = () => undefined
  await call(name, "context", { context: user })
  expect(asked).toContain("audience_members")
})

it("reads memberships only for a release that targets an audience", async () => {
  const name = "audience"
  await seed(replica, name, "old")
  const ask = async (attributes = {}) => {
    asked = []
    const { body } = await call(name, "evaluate", { context: { ...user, attributes } })
    return [body.decisions.layout.variant, asked.toSorted()]
  }
  await ask()
  expect(await ask()).toEqual(["on", ["profiles"]])
  const when = { path: "attributes.audiences", op: "contains" as const, value: "old@1" }
  for (const [version, next] of [
    { ...config("old"), flags: [{ ...config("old").flags[0], rules: [{ name: "direct", when }] }] },
    {
      flags: [
        { ...config("old").flags[0], rules: [{ name: "segment", when: { not: { not: { segment: "s" } } } }] },
      ],
      segments: { s: { any: [when] } },
    },
  ].entries()) {
    await publish(name, version + 2, next as Config)
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + (version + 1) * 60_000 })
    await ask()
    expect(await ask()).toEqual(["on", ["audience_members"]])
    vi.useRealTimers()
  }
  // Nobody can claim a membership.
  await publish(name, 4, {
    ...config("old"),
    flags: [
      { ...config("old").flags[0], rules: [{ name: "claimed", when: { ...when, value: "secret@1" } }] },
    ],
  })
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 600_000 })
  await ask()
  expect((await ask({ audiences: ["secret@1"] }))[0]).toBe("off")
})

it("answers with a recent release while it fetches the next, and never with an old one", async () => {
  const name = "stale"
  const start = Date.now()
  const at = (seconds: number) => vi.useFakeTimers({ toFake: ["Date"], now: start + seconds * 1_000 })
  const work: Promise<unknown>[] = []
  const context = { waitUntil: (p: Promise<unknown>) => void work.push(p) } as unknown as ExecutionContext
  const version = async () =>
    (await call(name, "evaluate", { context: user }, undefined, context)).body.version as number
  const reads = () => asked.splice(0).filter((table) => table === "releases").length
  at(0)
  await publish(name, 1, everyone())
  expect([await version(), reads()]).toEqual([1, 1])
  await publish(name, 2, everyone())
  at(4)
  expect([await version(), reads()]).toEqual([1, 0])
  // Several requests arrive. One fetches, and none of them waits.
  at(6)
  let arrive = () => {}
  const slow = new Promise<void>((resolve) => (arrive = resolve))
  before = () => slow
  expect([await version(), await version(), reads()]).toEqual([1, 1, 1])
  arrive()
  await Promise.all(work)
  expect([await version(), reads()]).toEqual([2, 0])
  // Nobody asked for a while. Whoever asks next waits for the truth.
  await publish(name, 3, everyone())
  at(37)
  expect([await version(), reads()]).toEqual([3, 1])
  // The next read lands on a replica that has not seen version 3.
  const db = await replica.getD1Database("DB")
  await db.prepare("UPDATE releases SET env='hidden' WHERE env=? AND version=3").bind(name).run()
  at(43)
  await version()
  await Promise.all(work)
  expect(await version()).toBe(3)
  await db.prepare("UPDATE releases SET env=? WHERE env='hidden'").bind(name).run()
  at(45)
  await version()
  await Promise.all(work)
  // While D1 fails, the last release answers until it is too old.
  before = () => Promise.reject(Error("D1 is down"))
  at(70)
  expect(await version()).toBe(3)
  await Promise.all(work)
  at(76)
  expect((await call(name, "evaluate", { context: user }, undefined, context)).status).toBe(503)
})
