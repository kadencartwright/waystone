import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Output from "alchemy/Output"
import { Config, Effect } from "effect"

// Bind the same catalog bucket used by the independently deployed ingestion stack.
export const lakeResources = Effect.gen(function* () {
  const catalog = yield* Config.String("WAYSTONE_LAKE_BUCKET").pipe(Config.withDefault(""))
  if (!catalog) return undefined
  const token = yield* Config.Redacted("BASIN_CATALOG_TOKEN")
  const landing = yield* Cloudflare.R2.Bucket("WarehouseLanding", { forceDestroy: false })
  const stream = yield* Cloudflare.Basin.Stream("DatasetStream", {
    http: false,
    workerBinding: { enabled: true },
    schema: {
      fields: [
        ...["project_id", "dataset", "generation", "row_key", "payload_json"].map((name) => ({
          name,
          type: "string" as const,
          required: true,
        })),
        { name: "ordinal", type: "int64", required: true },
        { name: "deleted", type: "bool", required: true },
      ],
    },
  })
  const sink = yield* Cloudflare.Basin.Sink("DatasetSink", {
    type: "basin_catalog",
    catalog,
    token,
    table: { namespace: "waymark", name: "datasets" },
    format: { type: "parquet", compression: "zstd" },
    rollingPolicy: { intervalSeconds: 300 },
  })
  const pipeline = yield* Cloudflare.Basin.Pipeline("DatasetPipeline", {
    sql: Output.interpolate`INSERT INTO ${sink.name} SELECT * FROM ${stream.name}`,
  })
  return { stream, landing, pipeline }
})
