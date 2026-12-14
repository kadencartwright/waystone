import * as Alchemy from "alchemy"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Config, Effect } from "effect"
import { readFile } from "node:fs/promises"
import { release, releaseProvider } from "./src/alchemy.ts"

export const flagsStack = (local: boolean) =>
  Alchemy.Stack(
    local ? "WaystoneFlagsLocal" : "WaystoneFlags",
    {
      providers: releaseProvider(),
      state: local ? Alchemy.localState() : Cloudflare.state(),
    },
    Effect.gen(function* () {
      const origin = yield* Config.String("FLAGSTONE_ORIGIN")
      if (local && !["127.0.0.1", "localhost", "[::1]"].includes(new URL(origin).hostname))
        throw new Error("Local tests require loopback")
      const path = yield* Config.String("FLAGSTONE_RELEASE")
      const spec = yield* Effect.promise(async () => JSON.parse(await readFile(path, "utf8")))
      const deployment = yield* release("Environment", origin, spec)
      return { state: deployment.state, version: deployment.version, reviewId: deployment.reviewId }
    }),
  )

export default flagsStack(false)
