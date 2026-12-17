// How long does a sleeping object take to answer, and which part of that is
// ours? Three copies of the same object that differ in the code around them.
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import { Config, Effect } from "effect"

const worker = (name: string, main: string, env: Record<string, any>, open = false) =>
  Cloudflare.Worker(name, {
    main,
    compatibility: { date: "2026-11-01" },
    workersDev: { enabled: open, previewsEnabled: false },
    env,
  })

export default Alchemy.Stack(
  "WaystoneWake",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const token = yield* Config.Redacted("WAKE_TOKEN")
    const own = (name: string) => Cloudflare.DurableObject(name, { storage: "sqlite" })
    const heavy = yield* worker("Heavy", "./src/heavy.ts", { PROFILES: own("Profile") })
    const light = yield* worker("Light", "./src/light.ts", { PROFILES: own("Profile") })
    const bare = yield* worker("Bare", "./src/bare.ts", { OBJECTS: own("Bare") })
    const caller = yield* worker(
      "Caller",
      "./src/caller.ts",
      {
        TOKEN: token,
        HEAVY: Cloudflare.DurableObject("Profile", { scriptName: heavy.workerName }),
        LIGHT: Cloudflare.DurableObject("Profile", { scriptName: light.workerName }),
        BARE: Cloudflare.DurableObject("Bare", { scriptName: bare.workerName }),
      },
      true,
    )
    return { url: caller.url }
  }),
)
