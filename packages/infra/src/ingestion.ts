import * as CF from "@alchemy.run/cloudflare"
import { Channel, Router } from "@alchemy.run/cloudflare/Basin/Channel"
import { quotaPreflight } from "@alchemy.run/cloudflare/Basin/Quota"
import { channels } from "@waystone/alchemy-product/Cloudflare/Channels"
import type { Input } from "alchemy"
import { Effect, Schema as S, type Redacted } from "effect"

export const Dataset = S.Struct({
  project_id: S.String,
  dataset: S.String,
  generation: S.String,
  row_key: S.String,
  payload_json: S.String,
  ordinal: S.Int,
  deleted: S.Boolean,
})

// Keep provider I/O separate from graph construction for offline plans and tests.
export const preflight = (datasets: boolean) => {
  const n = datasets ? 3 : 2
  return quotaPreflight(
    { streams: n, sinks: n, pipelines: n },
    { streams: 20, sinks: 20, pipelines: 20 },
  ).pipe(Effect.provide(CF.CloudflareApiLive()), Effect.orDie)
}

export const ingestion = Effect.fn("Ingestion")(function* ({
  catalogToken: token,
  forceDestroy = false,
  datasets = false,
}: {
  catalogToken: Input<Redacted.Redacted<string>>
  forceDestroy?: boolean
  datasets?: boolean
}) {
  const bucket = yield* CF.R2.Bucket("Lake", { forceDestroy })
  const catalog = yield* CF.Basin.Catalog("Catalog", {
    bucket,
    token,
    compaction: { state: "enabled" },
    snapshotExpiration: { state: "enabled" },
  })
  const { events, changes } = yield* channels(catalog, token)
  const dataset = datasets
    ? yield* Channel("Datasets", Dataset, {
        name: "datasets_v1",
        namespace: "product",
        catalog,
        token,
      })
    : undefined
  return {
    bucket,
    catalog,
    events: events.stream,
    changes: changes.stream,
    datasets: dataset?.stream,
    routes: Router(events, changes, ...(dataset ? [dataset] : [])),
    warehouse: catalog.name,
  }
})
