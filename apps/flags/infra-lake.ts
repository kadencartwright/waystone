import { ingestion, preflight } from "@waystone/infra/ingestion"
import { Config, Effect } from "effect"
import { RemovalPolicy } from "alchemy"

export const lakeResources = Effect.gen(function* () {
  const datasets = yield* Config.Boolean("WAYSTONE_DATASETS").pipe(Config.withDefault(false))
  yield* preflight(datasets)
  const lake = yield* ingestion({ catalogToken: yield* Config.Redacted("BASIN_CATALOG_TOKEN"), datasets })
  return { ...lake, sqlToken: yield* Config.Redacted("BASIN_SQL_TOKEN") }
}).pipe(RemovalPolicy.protect())
