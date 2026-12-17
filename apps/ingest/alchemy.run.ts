import { deploymentState } from "@waystone/infra/state";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { Stack } from "alchemy";
import { Config, Effect, Redacted } from "effect";
import { resources } from "@waystone/infra/ingestion";
import { parseProjects } from "./src/config.ts";

export default Stack(
  "WaystoneIngest",
  {
    providers: Cloudflare.providers(),
    state: deploymentState({
      workerName: "waystone-ingest-alchemy-state",
    }),
  },
  Effect.gen(function* () {
    const token = yield* Config.Redacted("BASIN_CATALOG_TOKEN");
    const sqlToken = yield* Config.Redacted("BASIN_SQL_TOKEN");
    const projects = yield* Config.Redacted("PROJECTS");
    if (!Redacted.value(token).trim())
      throw new Error("Missing BASIN_CATALOG_TOKEN");
    if (!Redacted.value(sqlToken).trim())
      throw new Error("Missing BASIN_SQL_TOKEN");
    const raw = Redacted.value(projects);
    if (Buffer.byteLength(raw) > 5_000)
      throw new Error("PROJECTS exceeds 5 KB");
    parseProjects(raw);
    return yield* resources(projects, token, sqlToken);
  }),
);
