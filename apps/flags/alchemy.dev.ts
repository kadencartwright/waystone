import { localCollector, localWarehouse } from "./src/worker/localTargets.ts"
import * as Command from "alchemy/Command"
import { createHmac } from "node:crypto"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import localProvider, { localLake } from "./infra-local-basin.ts"
import { localKeys } from "./scripts/dev.ts"
import * as Output from "alchemy/Output"
import { Layer, Effect, Redacted } from "effect"
import { ingestionWorker } from "@waystone/infra/ingestion"
import { application } from "./infra-app.ts"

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
  const { sql, stream } = yield* localLake({ warehouse, token: Redacted.make(token) })
  const { worker: ingest, profiles } = yield* ingestionWorker({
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
    identityFacts: stream("identity_facts"),
    identities: stream("identities"),
    links: stream("links"),
    denials: stream("denials"),
    repeats: stream("repeats"),
    facts: stream("facts"),
    warehouse,
    sqlToken: Redacted.make(token),
    sql,
  })
  const app = yield* application({
    admin,
    unit,
    ingest: { worker: ingest.workerName, profiles },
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
