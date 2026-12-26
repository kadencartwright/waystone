// A disposable copy of the application deployment: the production declarations for
// the lake and application, plus a probe Worker that measures from inside
// Cloudflare. `alchemy dev` builds the same thing on this machine.
//
// Nothing here is protected and the bucket deletes its contents, so one
// `alchemy destroy` removes everything. Never point real traffic at it.
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Command from "alchemy/Command"
import * as Output from "alchemy/Output"
import { ingestion, preflight } from "@waystone/infra/ingestion"
import { Config, Effect, Layer, Redacted } from "effect"
import { application } from "../flags/infra-app.ts"
import localProvider, { localLake } from "../flags/infra-local-basin.ts"
import { localCollector, localWarehouse } from "../flags/src/worker/localTargets.ts"
import { projects, trialKeys } from "./src/keys.ts"

const flags = "../flags"

// A token from .local/trial.env, or one this stack makes and destroys. The
// expiry is for the case where a destroy never happens.
const token = Effect.fn("Token")(function* (
  name: string,
  permissionGroups: Cloudflare.ApiToken.PermissionGroupName[],
) {
  const given = yield* Config.String(name).pipe(Config.withDefault(""))
  if (given.trim()) return Redacted.make(given.trim())
  const expiresOn = yield* Config.String("TRIAL_TOKENS_EXPIRE")
  if (!(Date.parse(expiresOn) > Date.now())) throw new Error("TRIAL_TOKENS_EXPIRE must be in the future")
  const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment
  const made = yield* Cloudflare.ApiToken.AccountApiToken(name, {
    accountId,
    expiresOn,
    policies: [
      {
        effect: "allow",
        permissionGroups,
        resources: { [`com.cloudflare.api.account.${accountId}`]: "*" },
      },
    ],
  })
  return made.value
})

export const trialResources = Effect.gen(function* () {
  const { dev } = yield* Alchemy.AlchemyContext
  const keys = trialKeys(Redacted.value(yield* Config.Redacted("TRIAL_SECRET")))
  const lake = dev
    ? yield* Effect.gen(function* () {
        const sqlToken = Redacted.make(keys.localSql)
        return {
          ...(yield* localLake({ warehouse: localWarehouse, token: sqlToken, root: flags })),
          routes: undefined,
        }
      })
    : yield* Effect.gen(function* () {
        const sqlToken = yield* token("BASIN_SQL_TOKEN", [
          "Workers R2 SQL Read",
          "Workers R2 Data Catalog Read",
          "Workers R2 Storage Read",
        ])
        const lake = yield* ingestion({
          catalogToken: yield* token("BASIN_CATALOG_TOKEN", [
            "Workers R2 Data Catalog Write",
            "Workers R2 Storage Write",
          ]),
          forceDestroy: true,
        })
        return { ...lake, sql: undefined, sqlToken }
      })

  const bridges = Object.fromEntries(
    projects.map((id) => {
      const { bridgeKey, erasureKey } = keys.project(id)
      // Requests travel over the service binding. This address reaches nobody.
      return [id, { origin: localCollector, key: bridgeKey, erasureKey }]
    }),
  )
  const app = yield* application({
    root: flags,
    admin: Redacted.make(keys.admin),
    unit: Redacted.make(keys.unit),
    product: lake,
    sql: lake.sql,
    bridges: Redacted.make(JSON.stringify(bridges)),
    lake: Output.map(
      Output.all(Output.asOutput(lake.warehouse), Output.asOutput(lake.sqlToken)),
      ([warehouse, sqlToken]) =>
        Redacted.make(
          JSON.stringify(
            Object.fromEntries(
              ["smoke", "queries"].map((id) => [
                id,
                { warehouse, token: Redacted.value(sqlToken), datasets: {}, reports: {} },
              ]),
            ),
          ),
        ),
    ),
    sources: Redacted.make(""),
    delivery: Redacted.make(""),
    webhookHosts: "",
  })
  const probe = yield* Cloudflare.Worker("Probe", {
    main: "./src/probe.ts",
    compatibility: { date: "2026-11-01" },
    dev: { host: "127.0.0.1", port: 1340 },
    workersDev: { enabled: true, previewsEnabled: false },
    env: {
      TOKEN: Redacted.make(keys.probe),
      FLAGS: app.worker,
      PRODUCT_DB: app.productDB!,
      ADMIN: Redacted.make(keys.admin),
      RUNNER: Cloudflare.DurableObject("Runner", { storage: "sqlite" }),
      EVENTS: lake.events,
      CHANGES: lake.changes,
    },
  })

  // The harness derives its own keys. It needs the addresses and the SQL token.
  yield* Command.Exec("Target", {
    command: "node harness/write-target.ts",
    memo: false,
    env: {
      TRIAL_MODE: dev ? "local" : "live",
      TRIAL_FLAGS: app.url,
      TRIAL_PROBE: probe.url.as<string>(),
      TRIAL_WAREHOUSE: lake.warehouse,
      TRIAL_SQL: lake.sql ? lake.sql.url.as<string>() : "",
      TRIAL_SQL_TOKEN: lake.sqlToken,
    },
  })
  return { flags: app.url, probe: probe.url }
})

export default Alchemy.Stack(
  "WaystoneTrial",
  {
    providers: Layer.merge(Cloudflare.providers(), localProvider),
    // State lives beside the code and dies with the trial. A hosted store would
    // be one more Worker to clean up.
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    if (!(yield* Alchemy.AlchemyContext).dev) yield* preflight(false)
    return yield* trialResources
  }),
)
