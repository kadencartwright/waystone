import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import { Config, Effect } from "effect"

export default Alchemy.Stack(
  "WaystoneRegions",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const own = (name: string) => Cloudflare.DurableObject(name, { storage: "sqlite" })
    const db = yield* Cloudflare.D1.Database("Traits", {
      migrations: "./migrations",
      readReplication: { mode: "auto" },
    })
    const worker = yield* Cloudflare.Worker("Regions", {
      main: "./src/worker.ts",
      compatibility: { date: "2026-11-01" },
      workersDev: { enabled: true, previewsEnabled: false },
      env: {
        TOKEN: yield* Config.Redacted("WAKE_TOKEN"),
        DB: db,
        RUNNER: own("Runner"),
        SHARD: own("Shard"),
        PERSON: own("Person"),
      },
    })
    return { url: worker.url }
  }),
)
