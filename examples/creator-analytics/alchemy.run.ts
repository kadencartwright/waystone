import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import * as Effect from "effect/Effect"

export default Alchemy.Stack(
  "CreatorAnalytics",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const worker = yield* Cloudflare.Worker("CreatorAnalytics", {
      main: "./src/Worker.ts",
      compatibility: { date: "2026-10-01" },
      dev: { host: "127.0.0.1", port: 8787 },
      crons: ["0 13 * * *"],
    })
    return { url: worker.url }
  }),
)
