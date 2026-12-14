import * as Cloudflare from "@alchemy.run/cloudflare";
import { AlchemyContext } from "alchemy";
import { Effect, Layer } from "effect";

// Reject "alchemy dev" on deployment entrypoints before initializing even
// the remote state store. The local graph owns all development resources.
export const deploymentOnly = Effect.gen(function* () {
  if ((yield* AlchemyContext).dev)
    return yield* Effect.die(
      new Error("Use npm run dev for Waystone's local Alchemy stack"),
    );
});

export const deploymentState = (
  options?: Parameters<typeof Cloudflare.state>[0],
) => Layer.unwrap(Effect.map(deploymentOnly, () => Cloudflare.state(options)));
