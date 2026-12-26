import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Alchemy from "alchemy"
import { Effect } from "effect"

export default Alchemy.Stack(
  "CheckoutExperiment",
  {
    providers: Cloudflare.providers(),
    state: Alchemy.localState(),
  },
  Effect.gen(function* () {
    if (!(yield* Alchemy.AlchemyContext).dev) throw Error("Demo identities are local only")
    const DB = yield* Cloudflare.D1.Database("CheckoutDB", { migrations: "./migrations" })
    const worker = yield* Cloudflare.Worker("Checkout", {
      main: "./src/Worker.ts",
      compatibility: { date: "2026-10-01", flags: ["nodejs_compat"] },
      dev: { host: "127.0.0.1", port: 8787 },
      env: { DB },
    })
    return { url: worker.url }
  }),
)
