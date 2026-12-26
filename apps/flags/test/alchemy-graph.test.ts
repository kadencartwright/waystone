import { resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { D1, Providers } from "@alchemy.run/cloudflare"
import { AlchemyContext, Stack, type StackSpec } from "alchemy"
import { Exec } from "alchemy/Command"
import { upstreamAny } from "alchemy/Output"
import * as Provider from "alchemy/Provider"
import { ConfigProvider, Effect, FileSystem, Redacted } from "effect"
import { expect, it } from "vitest"
import { ingestion } from "@waystone/infra/ingestion"
import { localResources } from "../alchemy.dev.ts"
import { application } from "../infra-app.ts"
import { LocalBasin } from "../infra-local-basin.ts"

const graph = (): StackSpec => ({
  name: "Offline",
  stage: "test",
  resources: {},
  actions: {},
  bindings: {},
  output: {},
})

// Register both production stacks into one empty graph for comparison.
const deployed = Effect.gen(function* () {
  const secret = Redacted.make("offline")
  const lake = yield* ingestion({ catalogToken: secret, datasets: true })
  yield* application({
    admin: secret,
    unit: secret,
    lake: secret,
    sources: secret,
    delivery: secret,
    bridges: secret,
    webhookHosts: "",
    product: { ...lake, sqlToken: secret },
    datasets: lake.datasets,
  })
})

const forbidden = (): never => {
  throw new Error("Only resource declarations are allowed in this test")
}
const offline = { reconcile: forbidden, delete: forbidden }
type Services = Effect.Services<typeof localResources | typeof deployed>

// Never load a local secrets file, start the sidecar, run the seed command,
// bootstrap state, or resolve a Cloudflare credential in a graph test.
function register(
  stack: StackSpec,
  dev: boolean,
  program: Effect.Effect<unknown, unknown, Services>,
  observability?: string,
) {
  return Effect.runPromise(
    program.pipe(
      Effect.provideService(Stack, stack),
      Effect.provideService(AlchemyContext, { dev, adopt: false, dotAlchemy: ".alchemy" }),
      Effect.provideService(Providers, {
        kind: "ProviderCollection",
        providers: {},
        get: forbidden,
      }),
      Effect.provide(Provider.succeed(LocalBasin, offline)),
      Effect.provide(Provider.succeed(Exec, offline)),
      Effect.provide(
        FileSystem.layerNoop({
          makeDirectory: () => Effect.void,
          exists: () => Effect.succeed(true),
          readFileString: (path) => {
            expect(dev).toBe(true)
            expect(path).toBe(".local/secrets.env")
            return Effect.succeed(
              `FLAGSTONE_LOCAL_ADMIN=${"a".repeat(64)}\nFLAGSTONE_LOCAL_UNIT=${"b".repeat(64)}\n`,
            )
          },
        }),
      ),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            ...(observability === undefined ? {} : { WAYSTONE_OBSERVABILITY: observability }),
            BASIN_CATALOG_TOKEN: "offline",
          }),
        ),
      ),
    ),
  )
}

const bindings = (stack: StackSpec, worker: string) =>
  Object.fromEntries(stack.bindings[worker].map(({ sid, data }) => [sid, data.bindings[0]]))
const dependencies = (value: unknown) => Object.keys(upstreamAny(value)).sort()

it("rejects the pilot before registering resources outside alchemy dev", async () => {
  const stack = graph()
  await expect(register(stack, false, localResources)).rejects.toThrow("only runs under alchemy dev")
  expect(Object.keys(stack.resources)).toEqual([])
})

it("only declares offline resources and seeds the pilot after the application Worker", async () => {
  const local = graph()
  await register(local, true, localResources)
  const { resources } = local
  // This allowlist excludes live catalog, stream, sink and pipeline resources.
  expect(Object.fromEntries(Object.entries(resources).map(([name, r]) => [name, r.Type]))).toEqual({
    Iceberg: "Waystone.LocalBasin",
    LocalBasin: "Cloudflare.Worker",
    ProductDB: "Cloudflare.D1Database",
    WaystoneDB: "Cloudflare.D1Database",
    WarehouseLanding: "Cloudflare.R2.Bucket",
    Waystone: "Cloudflare.Worker",
    Seed: "Command.Exec",
  })
  for (const resource of Object.values(resources)) expect(resource.Mode).not.toBe("live")
  for (const name of ["LocalBasin", "Waystone"]) {
    expect(resources[name].Props.dev.host).toBe("127.0.0.1")
  }
  expect(resources.LocalBasin.Props.main).toBe("./scripts/local-basin.ts")
  const gateway = bindings(local, "LocalBasin")
  expect(gateway.TOKEN.type).toBe("secret_text")
  expect(dependencies(gateway.ORIGIN)).toEqual(["Iceberg"])
  expect(resources.Seed.Props.command).toBe("node scripts/seed.ts")
  expect(resources.Seed.Props.memo).toBe(false)
  expect(dependencies(resources.Seed.Props.env.WAYSTONE_LOCAL_URL)).toEqual(["Waystone"])
  expect(Redacted.isRedacted(resources.Seed.Props.env.FLAGSTONE_LOCAL_ADMIN)).toBe(true)
})

it("keeps Worker sources, assets, schedules, storage and secret bindings identical across stages", async () => {
  const local = graph()
  const production = graph()
  await register(local, true, localResources)
  await register(production, false, deployed)
  const flags = fileURLToPath(new URL("../", import.meta.url))
  for (const worker of ["Waystone"]) {
    const root = flags
    const dev = local.resources[worker].Props
    const cloud = production.resources[worker].Props
    expect(resolve(flags, dev.main)).toBe(resolve(root, cloud.main))
    expect(resolve(flags, dev.assets.directory)).toBe(resolve(root, cloud.assets.directory))
    expect(dev.compatibility).toEqual(cloud.compatibility)
    expect(dev.crons).toEqual(cloud.crons)
    expect(dev.observability).toEqual(cloud.observability)
    const common = bindings(production, worker)
    const actual = bindings(local, worker)
    expect(Object.keys(actual).sort()).toEqual(
      [...Object.keys(common).filter((k) => k !== "PRODUCT_ROUTES"), "BASIN_SQL"].sort(),
    )
    for (const [name, binding] of Object.entries(common)) {
      if (binding.type === "pipelines" || name === "PRODUCT_ROUTES") continue
      if (name === "WAREHOUSE") {
        expect(dependencies(binding)).toEqual(["Catalog"])
        continue
      }
      expect(actual[name].type).toBe(binding.type)
      expect(actual[name].className).toBe(binding.className)
      expect(actual[name].storage).toBe(binding.storage)
      expect(dependencies(actual[name])).toEqual(dependencies(binding))
    }
  }
  expect(local.resources.Waystone.Props.crons).toEqual(["* * * * *"])
  expect(local.resources.WaystoneDB.Props.migrations).toBe("./migrations")
  expect(local.resources.WaystoneDB.Props.migrations).toBe(production.resources.WaystoneDB.Props.migrations)
  // Without this, sessions silently read the primary.
  for (const stack of [local, production])
    for (const name of ["WaystoneDB", "ProductDB"])
      expect(stack.resources[name].Props.readReplication).toEqual({ mode: "auto" })
  const app = bindings(local, "Waystone")
  expect(app.BASIN_SQL.type).toBe("service")
  expect(dependencies(app.BASIN_SQL)).toEqual(["LocalBasin"])
  expect(app.INGEST).toBeUndefined()
  expect(dependencies(app.PRODUCT_DB)).toEqual(["ProductDB"])
  const cloud = bindings(production, "Waystone")
  expect(dependencies(cloud.PRODUCT_ROUTES)).toEqual([
    "ChangesPipeline",
    "DatasetsPipeline",
    "EventsPipeline",
  ])
  for (const [key, stream] of Object.entries({
    events_v1: "Events",
    changes_v1: "Changes",
    DATASETS: "Datasets",
  })) {
    const table = stream.toLowerCase() + "_v1"
    expect(app[key]).toMatchObject({ type: "service", entrypoint: "Stream", props: { table } })
    expect(dependencies(app[key])).toEqual(["LocalBasin"])
    expect(dependencies(cloud[key])).toEqual([stream + "Stream"])
    expect(production.resources[stream + "Sink"].Props.table).toEqual({ namespace: "product", name: table })
  }
})

it("declares just the two core pipelines without datasets", async () => {
  const stack = graph()
  await register(stack, false, ingestion({ catalogToken: Redacted.make("offline") }))
  expect(
    Object.keys(stack.resources)
      .filter((n) => n.endsWith("Pipeline"))
      .sort(),
  ).toEqual(["ChangesPipeline", "EventsPipeline"])
})

it("refuses to initialize deployment state in dev mode", async () => {
  const { deploymentOnly } = await import("@waystone/infra/state")
  const dev = { dev: true, adopt: false, dotAlchemy: ".alchemy" }
  const build = deploymentOnly.pipe(Effect.provideService(AlchemyContext, dev))
  await expect(Effect.runPromise(build)).rejects.toThrow("Use pnpm dev")
})

it("keeps invocation logs off and makes Worker diagnostics configurable through Alchemy", async () => {
  for (const setting of [undefined, "false"]) {
    const stack = graph()
    await register(stack, false, deployed, setting)
    const enabled = setting === undefined
    expect(stack.resources.Waystone.Props.observability).toEqual({
      enabled,
      logs: { enabled, invocationLogs: false },
    })
  }
  await expect(register(graph(), false, deployed, "invalid")).rejects.toThrow()
})
