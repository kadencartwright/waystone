import { localCollector, localWarehouse } from "./src/worker/localTargets.ts"
import * as Command from "alchemy/Command"
import { createHmac } from "node:crypto"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import localProvider, { LocalBasin } from "./infra-local-basin.ts"
import { localKeys } from "./scripts/dev.ts"
import * as Output from "alchemy/Output"
import { Config, Layer, Effect, Redacted, Schema } from "effect"
import { ingestionWorker } from "../ingest/infra/resources.ts"
import { eventFields, factFields, identityFields } from "../ingest/src/contract.ts"
import { application } from "./infra-app.ts"
import { datasetFields } from "./infra-lake.ts"

const schemas = {
  events: eventFields,
  identities: identityFields,
  facts: factFields,
  datasets: datasetFields,
}

export const localResources = Effect.gen(function* () {
  if (!(yield* Alchemy.AlchemyContext).dev)
    return yield* Effect.die(new Error("This stack only runs under alchemy dev"))
  const { admin, unit } = yield* localKeys
  const secret = (key: string) =>
    createHmac("sha256", Redacted.value(unit))
      .update("pilot:" + key)
      .digest("hex")
  const token = secret("basin")
  const warehouse = localWarehouse
  const bridgeKey = secret("bridge")
  const erasureKey = secret("erasure")
  const commitDelayMs = yield* Config.schema(
    Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 3_600_000 })),
    "WAYSTONE_LOCAL_COMMIT_MS",
  ).pipe(Config.withDefault(1_000))
  const service = yield* LocalBasin("Iceberg", {
    warehouse,
    token: Redacted.make(token),
    schemas,
    commitDelayMs,
  })
  const sql = yield* Cloudflare.Worker("LocalBasin", {
    main: "./scripts/local-basin.ts",
    compatibility: { date: "2026-10-01" },
    dev: { host: "127.0.0.1", port: 1339 },
    env: {
      TOKEN: Redacted.make(token),
      ORIGIN: service.origin,
    },
  })
  const stream = (table: keyof typeof schemas) =>
    Cloudflare.WorkerEntrypoint(sql, { entrypoint: "Stream", props: { table } })
  const ingest = yield* ingestionWorker({
    root: "../ingest",
    projects: Redacted.make(
      JSON.stringify([
        {
          id: "pilot",
          key: secret("public"),
          bridgeKey,
          erasureKey,
          adminKey: secret("admin"),
          requireSignedIdentity: true,
        },
      ]),
    ),
    events: stream("events"),
    identities: stream("identities"),
    facts: stream("facts"),
  })
  const app = yield* application({
    admin,
    unit,
    ingest,
    sql,
    datasets: stream("datasets"),
    bridges: Redacted.make(JSON.stringify({ pilot: { origin: localCollector, key: bridgeKey, erasureKey } })),
    lake: Redacted.make(JSON.stringify({ pilot: { warehouse, token, datasets: {}, reports: {} } })),
    sources: Redacted.make(""),
    delivery: Redacted.make(""),
    webhookHosts: "",
  })
  yield* Command.Exec("Seed", {
    command: "node scripts/seed.ts",
    memo: false,
    env: { WAYSTONE_LOCAL_URL: app.url, FLAGSTONE_LOCAL_ADMIN: admin },
  })
  return { console: Output.interpolate`${app.url}/?env=pilot`, ingestion: ingest.url }
})

export default Alchemy.Stack(
  "WaystonePilot",
  { providers: Layer.merge(Cloudflare.providers(), localProvider), state: Alchemy.localState() },
  localResources,
)
