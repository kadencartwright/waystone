import * as CF from "@alchemy.run/cloudflare";
import type { Input } from "alchemy";
import { Effect, type Redacted } from "effect";
import { rollingSeconds, schemas } from "../Contracts.ts";

export const channels = (catalog: CF.Basin.Catalog, token: Input<Redacted.Redacted<string>>) =>
  Effect.gen(function* () {
    const options = { namespace: "product", intervalSeconds: rollingSeconds, token, catalog };
    const events = yield* CF.Basin.Channel("Events", schemas.events_v1, {
      ...options,
      name: "events_v1",
    });
    const changes = yield* CF.Basin.Channel("Changes", schemas.changes_v1, {
      ...options,
      name: "changes_v1",
    });
    return { events, changes };
  });
