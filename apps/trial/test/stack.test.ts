import assert from "node:assert/strict"
import test from "node:test"
import { CloudflareEnvironment, Providers } from "@alchemy.run/cloudflare"
import { AlchemyContext, Stack, type StackSpec } from "alchemy"
import { Exec } from "alchemy/Command"
import { upstreamAny } from "alchemy/Output"
import * as Provider from "alchemy/Provider"
import { ConfigProvider, Effect } from "effect"
import { resources } from "@waystone/infra/ingestion"
import { Redacted } from "effect"
import { LocalBasin } from "../../flags/infra-local-basin.ts"
import { trialResources } from "../alchemy.run.ts"

const graph = (): StackSpec => ({
  name: "Offline",
  stage: "test",
  resources: {},
  actions: {},
  bindings: {},
  output: {},
})
const forbidden = (): never => assert.fail("a graph test must not touch a provider")
const offline = { reconcile: forbidden, delete: forbidden }

async function register(
  dev: boolean,
  program: Effect.Effect<unknown, unknown, any> = trialResources,
  config: Record<string, string> = {},
) {
  const stack = graph()
  await Effect.runPromise(
    program.pipe(
      Effect.provideService(Stack, stack),
      Effect.provideService(AlchemyContext, { dev, adopt: false, dotAlchemy: ".alchemy" }),
      Effect.provideService(Providers, { kind: "ProviderCollection", providers: {}, get: forbidden }),
      Effect.provide(Provider.succeed(LocalBasin, offline)),
      Effect.provide(Provider.succeed(Exec, offline)),
      Effect.provideService(CloudflareEnvironment, Effect.succeed({ accountId: "acc" }) as never),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            TRIAL_SECRET: "a".repeat(64),
            BASIN_CATALOG_TOKEN: "offline-catalog",
            BASIN_SQL_TOKEN: "offline-sql",
            ...config,
          }),
        ),
      ),
    ) as Effect.Effect<unknown>,
  )
  return stack
}
const bindings = (stack: StackSpec, worker: string) =>
  Object.fromEntries(stack.bindings[worker].map(({ sid, data }) => [sid, data.bindings[0]]))

test("everything in a live trial can be destroyed", async () => {
  const stack = await register(false)
  for (const [name, resource] of Object.entries(stack.resources))
    assert.ok(!["protect", "retain"].includes(resource.RemovalPolicy as string), name)
  assert.equal(stack.resources.Lake.Props.forceDestroy, true)
  const buckets = Object.values(stack.resources).filter((r) => r.Type === "Cloudflare.R2.Bucket")
  assert.equal(buckets.length, 1)
})

test("a live trial deploys the production lake and ingestion Worker", async () => {
  const trial = await register(false)
  const secret = Redacted.make("offline")
  const production = await register(false, resources(secret, secret, secret))
  for (const [name, resource] of Object.entries(production.resources)) {
    assert.equal(trial.resources[name]?.Type, resource.Type, name)
    if (/Stream$/.test(name)) assert.deepEqual(trial.resources[name].Props, resource.Props)
    if (/Sink$/.test(name)) {
      const { rollingPolicy, format, table } = resource.Props
      assert.deepEqual(
        { rollingPolicy, format, table },
        {
          rollingPolicy: trial.resources[name].Props.rollingPolicy,
          format: trial.resources[name].Props.format,
          table: trial.resources[name].Props.table,
        },
      )
    }
  }
  const { crons, compatibility, observability } = production.resources.Ingest.Props
  assert.deepEqual(trial.resources.Ingest.Props.crons, crons)
  assert.deepEqual(trial.resources.Ingest.Props.compatibility, compatibility)
  assert.deepEqual(trial.resources.Ingest.Props.observability, observability)
  assert.deepEqual(
    Object.keys(bindings(trial, "Ingest")).sort(),
    Object.keys(bindings(production, "Ingest")).sort(),
  )
})

test("a local trial declares nothing that needs an account", async () => {
  const stack = await register(true, trialResources, { BASIN_CATALOG_TOKEN: "", BASIN_SQL_TOKEN: "" })
  const types = new Set(Object.values(stack.resources).map((r) => r.Type))
  assert.deepEqual([...types].sort(), [
    "Cloudflare.D1Database",
    "Cloudflare.Worker",
    "Command.Exec",
    "Waystone.LocalBasin",
  ])
})

test("flags and the probe reach ingestion through bindings, and no secret is plain text", async () => {
  for (const dev of [true, false]) {
    const stack = await register(dev)
    const flags = bindings(stack, "Waystone")
    assert.equal(flags.INGEST.type, "service")
    assert.deepEqual(Object.keys(upstreamAny(flags.INGEST)), ["Ingest"])
    assert.deepEqual(Object.keys(upstreamAny(flags.INGEST_DB)), ["Profiles"])
    const probe = bindings(stack, "Probe")
    assert.equal(probe.TOKEN.type, "secret_text")
    assert.equal(probe.PROFILES.className, "Profile")
    assert.deepEqual(Object.keys(upstreamAny(probe.PROFILES.scriptName)), ["Ingest"])
    for (const name of ["BRIDGES", "ADMIN_TOKEN", "UNIT_SECRET"])
      assert.equal(flags[name].type, "secret_text")
  }
})

const expires = "2999-01-01T00:00:00Z"
const minted = { BASIN_CATALOG_TOKEN: "", BASIN_SQL_TOKEN: " ", TRIAL_TOKENS_EXPIRE: expires }

test("a live trial makes the tokens it was not given, limited and expiring", async () => {
  const stack = await register(false, trialResources, minted)
  const granted = (name: string) => {
    const { policies, expiresOn } = stack.resources[name].Props
    assert.equal(expiresOn, expires)
    assert.equal(policies.length, 1)
    assert.deepEqual(policies[0].resources, { "com.cloudflare.api.account.acc": "*" })
    return policies[0].permissionGroups
  }
  assert.deepEqual(granted("BASIN_CATALOG_TOKEN"), [
    "Workers R2 Data Catalog Write",
    "Workers R2 Storage Write",
  ])
  assert.deepEqual(
    granted("BASIN_SQL_TOKEN").filter((name: string) => !name.endsWith("Read")),
    [],
  )
  // Each consumer must wait for its own token.
  const sources = (value: unknown) => Object.keys(upstreamAny(value))
  assert.deepEqual(sources(stack.resources.eventsSink.Props.token), ["BASIN_CATALOG_TOKEN"])
  assert.deepEqual(sources(stack.resources.Target.Props.env.TRIAL_SQL_TOKEN), ["BASIN_SQL_TOKEN"])

  const given = await register(false)
  assert.ok(!Object.values(given.resources).some((r) => r.Type.startsWith("Cloudflare.ApiToken")))
})

test("a live trial refuses to start without a secret or with stale tokens", async () => {
  const stale = { ...minted, TRIAL_TOKENS_EXPIRE: "2020-01-01T00:00:00Z" }
  await assert.rejects(register(false, trialResources, stale), /TRIAL_TOKENS_EXPIRE/)
  await assert.rejects(register(false, trialResources, { TRIAL_SECRET: "short" }), /TRIAL_SECRET/)
})
