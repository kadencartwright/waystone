import * as Cloudflare from "@alchemy.run/cloudflare";
import { RemovalPolicy } from "alchemy";
import * as Output from "alchemy/Output";
import { Effect, type Redacted } from "effect";
import { eventFields, identityFields, factFields } from "@waystone/protocol/contract";

type Secret = Redacted.Redacted<string>;
type Fields = Readonly<Record<string, "string" | "int64" | "bool" | "float64">>;

function channel(
  name: string,
  columns: Fields,
  catalog: Cloudflare.Basin.Catalog,
  token: Secret,
) {
  return Effect.gen(function* () {
    const stream = yield* Cloudflare.Basin.Stream(`${name}Stream`, {
      http: false,
      workerBinding: { enabled: true },
      schema: {
        fields: Object.entries(columns).map(([field, type]) => ({
          name: field,
          type,
          required: true,
        })),
      },
    });

    // The Iceberg sink owns table creation. A separately created table would
    // cause Cloudflare to reject the sink.
    const sink = yield* Cloudflare.Basin.Sink(`${name}Sink`, {
      type: "basin_catalog",
      catalog,
      token,
      table: { namespace: "waymark", name },
      format: { type: "parquet", compression: "zstd" },
      rollingPolicy: { intervalSeconds: 300 },
    });
    const pipeline = yield* Cloudflare.Basin.Pipeline(`${name}Pipeline`, {
      sql: Output.interpolate`INSERT INTO ${sink.name} SELECT * FROM ${stream.name}`,
    });

    return { stream, pipeline };
  });
}

export function resources(projects: Secret, catalogToken: Secret) {
  return Effect.gen(function* () {
    const bucket = yield* Cloudflare.R2.Bucket("Lake", { forceDestroy: false });
    const catalog = yield* Cloudflare.Basin.Catalog("Catalog", {
      bucket,
      token: catalogToken,
      compaction: { state: "enabled" },
      snapshotExpiration: { state: "enabled" },
    });

    const events = yield* channel("events", eventFields, catalog, catalogToken);
    const facts = yield* channel("facts", factFields, catalog, catalogToken);
    const identities = yield* channel(
      "identities",
      identityFields,
      catalog,
      catalogToken,
    );
    const worker = yield* ingestionWorker({
      projects,
      events: events.stream,
      identities: identities.stream,
      facts: facts.stream,
      // Make the first deploy wait for all three SQL routes.
      tags: [
        Output.interpolate`waymark:events:${events.pipeline.pipelineId}`,
        Output.interpolate`waymark:identities:${identities.pipeline.pipelineId}`,
        Output.interpolate`waymark:facts:${facts.pipeline.pipelineId}`,
      ],
    });
    return {
      url: worker.url,
      bucket: bucket.bucketName,
      catalogUri: catalog.catalogUri,
      warehouse: catalog.name,
      eventsPipeline: events.pipeline.name,
      identitiesPipeline: identities.pipeline.name,
      factsPipeline: facts.pipeline.name,
    };
  }).pipe(RemovalPolicy.protect());
}

type StreamBinding =
  Cloudflare.Basin.Stream | Cloudflare.WorkerEntrypointBinding;

export const ingestionWorker = Effect.fn("IngestionWorker")(function* ({
  projects,
  events,
  identities,
  facts,
  tags,
  root = ".",
}: {
  projects: Secret;
  events: StreamBinding;
  identities: StreamBinding;
  facts: StreamBinding;
  tags?: Output.Output<string>[];
  root?: string;
}) {
  return yield* Cloudflare.Worker("Ingest", {
    main: `${root}/src/worker.ts`,
    compatibility: { date: "2026-11-01" },
    dev: { host: "127.0.0.1", port: 1338 },
    assets: { directory: `${root}/public` },
    workersDev: { enabled: true, previewsEnabled: false },
    observability: {
      enabled: true,
      logs: { enabled: true, invocationLogs: false },
    },
    tags,
    env: {
      PROJECTS: projects,
      JOURNALS: Cloudflare.DurableObject("Journal", { storage: "sqlite" }),
      EVENTS: events,
      IDENTITIES: identities,
      FACTS: facts,
    },
  });
});
