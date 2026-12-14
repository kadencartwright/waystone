import { deploymentState } from "@waystone/infra/state"
import * as Alchemy from "alchemy"
import { Effect } from "effect"
import { readDeclaration, release, releaseProvider, type ReleaseSpec } from "@waystone/infra/management"

export const flagsStack = (local: boolean) =>
  Alchemy.Stack(
    local ? "WaystoneFlagsLocal" : "WaystoneFlags",
    {
      providers: releaseProvider(),
      state: local ? Alchemy.localState() : deploymentState(),
    },
    Effect.gen(function* () {
      const { origin, input } = yield* readDeclaration(local, "FLAGSTONE_RELEASE")
      const deployment = yield* release("Environment", origin, input as ReleaseSpec)
      return { state: deployment.state, version: deployment.version, reviewId: deployment.reviewId }
    }),
  )

export default flagsStack(false)
