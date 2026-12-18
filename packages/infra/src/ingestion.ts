import * as Cloudflare from "@alchemy.run/cloudflare";
import { type Input, RemovalPolicy } from "alchemy";
import * as Output from "alchemy/Output";
import { Effect, type Redacted } from "effect";
import {
  denialFields,
  eventFields,
  factFields,
  identityFactFields,
  identityFields,
  linkFields,
  repeatFields,
} from "@waystone/protocol/contract";

type Secret = Input<Redacted.Redacted<string>>;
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

// The lake and the Worker in front of it. Production protects these. The trial
// stack in apps/trial deploys the same declarations and deletes them again.
export const ingestion = Effect.fn("Ingestion")(function* ({
  projects,
  catalogToken,
  sqlToken,
  forceDestroy = false,
  root,
}: {
  projects: Secret;
  catalogToken: Secret;
  sqlToken: Secret;
  // Lets a destroy delete a bucket that still holds data.
  forceDestroy?: boolean;
  root?: string;
}) {
  const bucket = yield* Cloudflare.R2.Bucket("Lake", { forceDestroy });
  const catalog = yield* Cloudflare.Basin.Catalog("Catalog", {
    bucket,
    token: catalogToken,
    compaction: { state: "enabled" },
    snapshotExpiration: { state: "enabled" },
  });

  const table = (name: string, fields: Fields) =>
    channel(name, fields, catalog, catalogToken);
  const events = yield* table("events", eventFields);
  const facts = yield* table("facts", factFields);
  const identityFacts = yield* table("identity_facts", identityFactFields);
  const identities = yield* table("identities", identityFields);
  const links = yield* table("links", linkFields);
  const denials = yield* table("denials", denialFields);
  const repeats = yield* table("repeats", repeatFields);
  const { worker, profiles } = yield* ingestionWorker({
    root,
    projects,
    events: events.stream,
    identityFacts: identityFacts.stream,
    identities: identities.stream,
    links: links.stream,
    denials: denials.stream,
    repeats: repeats.stream,
    facts: facts.stream,
    warehouse: catalog.name,
    sqlToken,
    // Make the first deploy wait for every SQL route.
    tags: [
      Output.interpolate`waymark:events:${events.pipeline.pipelineId}`,
      Output.interpolate`waymark:identity_facts:${identityFacts.pipeline.pipelineId}`,
      Output.interpolate`waymark:identities:${identities.pipeline.pipelineId}`,
      Output.interpolate`waymark:links:${links.pipeline.pipelineId}`,
      Output.interpolate`waymark:denials:${denials.pipeline.pipelineId}`,
      Output.interpolate`waymark:repeats:${repeats.pipeline.pipelineId}`,
      Output.interpolate`waymark:facts:${facts.pipeline.pipelineId}`,
    ],
  });
  return {
    worker,
    profiles,
    bucket,
    catalog,
    tables: { events, identityFacts, identities, links, denials, repeats, facts },
  };
});

export function resources(
  projects: Secret,
  catalogToken: Secret,
  sqlToken: Secret,
) {
  return Effect.gen(function* () {
    const { worker, profiles, bucket, catalog, tables } = yield* ingestion({
      projects,
      catalogToken,
      sqlToken,
    });
    return {
      url: worker.url,
      // The flags Worker binds this script to deliver captures, and this
      // database to read the traits it targets.
      worker: worker.workerName,
      database: profiles.databaseName,
      bucket: bucket.bucketName,
      catalogUri: catalog.catalogUri,
      warehouse: catalog.name,
      eventsPipeline: tables.events.pipeline.name,
      identityFactsPipeline: tables.identityFacts.pipeline.name,
      identitiesPipeline: tables.identities.pipeline.name,
      linksPipeline: tables.links.pipeline.name,
      denialsPipeline: tables.denials.pipeline.name,
      repeatsPipeline: tables.repeats.pipeline.name,
      factsPipeline: tables.facts.pipeline.name,
    };
  }).pipe(RemovalPolicy.protect());
}

type StreamBinding =
  Cloudflare.Basin.Stream | Cloudflare.WorkerEntrypointBinding;

export const ingestionWorker = Effect.fn("IngestionWorker")(function* ({
  projects,
  events,
  identityFacts,
  identities,
  links,
  denials,
  repeats,
  facts,
  warehouse,
  sqlToken,
  sql,
  tags,
  root = ".",
}: {
  projects: Secret;
  events: StreamBinding;
  identityFacts: StreamBinding;
  identities: StreamBinding;
  links: StreamBinding;
  denials: StreamBinding;
  repeats: StreamBinding;
  facts: StreamBinding;
  warehouse: string | Output.Output<string>;
  sqlToken: Secret;
  // Local development answers Basin SQL from this Worker.
  sql?: Cloudflare.Worker;
  tags?: Output.Output<string>[];
  root?: string;
}) {
  // Flag checks anywhere read traits from the nearest replica.
  const profiles = yield* Cloudflare.D1.Database("Profiles", {
    migrations: `${root}/migrations`,
    readReplication: { mode: "auto" },
  });
  const worker = yield* Cloudflare.Worker("Ingest", {
    main: `${root}/src/worker.ts`,
    compatibility: { date: "2026-11-01" },
    dev: { host: "127.0.0.1", port: 1338 },
    assets: { directory: `${root}/public` },
    workersDev: { enabled: true, previewsEnabled: false },
    // Folds new identity facts and lists events that were stored twice.
    crons: ["17 * * * *"],
    observability: {
      enabled: true,
      logs: { enabled: true, invocationLogs: false },
    },
    tags,
    env: {
      PROJECTS: projects,
      PROFILES: Cloudflare.DurableObject("Profile", { storage: "sqlite" }),
      DB: profiles,
      CONTROL: Cloudflare.DurableObject("Control", { storage: "sqlite" }),
      EVENTS: events,
      IDENTITY_FACTS: identityFacts,
      IDENTITIES: identities,
      LINKS: links,
      DENIALS: denials,
      REPEATS: repeats,
      FACTS: facts,
      WAREHOUSE: warehouse,
      BASIN_SQL_TOKEN: sqlToken,
      ...(sql ? { BASIN_SQL: sql } : {}),
    },
  });
  return { worker, profiles };
});
