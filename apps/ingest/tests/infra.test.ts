import assert from "node:assert/strict";
import test from "node:test";
import { Providers } from "@alchemy.run/cloudflare";
import { Stack, inMemoryState, type StackSpec } from "alchemy";
import { evaluate, upstreamAny } from "alchemy/Output";
import { Effect, Redacted } from "effect";
import { resources } from "@waystone/infra/ingestion";
import {
  denialFields,
  eventFields,
  factFields,
  identityFactFields,
  identityFields,
  linkFields,
  repeatFields,
} from "@waystone/protocol/contract";

test("Alchemy routes private streams to distinct Iceberg tables before exposing ingestion", async () => {
  // Register the actual declarations against an empty stack. No provider,
  // credential lookup, state bootstrap, plan, or Cloudflare account is involved.
  const stack: StackSpec = {
    name: "WaystoneIngest",
    stage: "offline",
    resources: {},
    actions: {},
    bindings: {},
    output: {},
  };
  await Effect.runPromise(
    resources(
      Redacted.make("[]"),
      Redacted.make("fake-token"),
      Redacted.make("fake-sql-token"),
    ).pipe(
      Effect.provideService(Stack, stack),
      Effect.provideService(Providers, {
        kind: "ProviderCollection",
        providers: {},
        get: () => assert.fail("unexpected provider access"),
      }),
    ),
  );

  const { resources: graph } = stack;
  const bindings = Object.fromEntries(
    stack.bindings.Ingest.map(({ sid, data }) => [sid, data.bindings[0]]),
  );
  assert.equal(bindings.PROJECTS.type, "secret_text");
  assert.equal(bindings.BASIN_SQL_TOKEN.type, "secret_text");
  for (const [name, className] of [
    ["PROFILES", "Profile"],
    ["CONTROL", "Control"],
  ]) {
    assert.equal(bindings[name].className, className);
    assert.equal(bindings[name].storage, "sqlite");
  }
  assert.equal(bindings.DB.type, "d1");
  assert.deepEqual(Object.keys(upstreamAny(bindings.DB)), ["Profiles"]);
  assert.deepEqual(graph.Profiles.Props, {
    migrations: "./migrations",
    readReplication: { mode: "auto" },
  });
  assert.deepEqual(graph.Ingest.Props.crons, ["17 * * * *"]);
  assert.equal(graph.Ingest.Props.assets.directory, "./public");
  assert.deepEqual(Object.keys(upstreamAny(graph.Catalog.Props)), ["Lake"]);
  for (const resource of Object.values(graph))
    assert.equal(resource.RemovalPolicy, "protect");

  for (const [name, fields] of Object.entries({
    events: eventFields,
    identity_facts: identityFactFields,
    identities: identityFields,
    links: linkFields,
    denials: denialFields,
    repeats: repeatFields,
    facts: factFields,
  })) {
    const stream = graph[`${name}Stream`];
    const sink = graph[`${name}Sink`];
    const pipeline = graph[`${name}Pipeline`];
    const binding = bindings[name.toUpperCase()];
    assert.equal(binding.type, "pipelines");
    assert.equal(stream.Props.http, false);
    assert.equal(stream.Props.workerBinding.enabled, true);
    assert.deepEqual(
      stream.Props.schema.fields,
      Object.entries(fields).map(([name, type]) => ({
        name,
        type,
        required: true,
      })),
    );
    assert.equal(sink.Props.type, "basin_catalog");
    assert.equal(sink.Props.catalog, graph.Catalog);
    assert.deepEqual(sink.Props.table, { namespace: "waymark", name });
    assert.equal(sink.Props.format.type, "parquet");
    assert.ok(upstreamAny(graph.Ingest.Props)[pipeline.FQN]);

    const resolved = await Effect.runPromise(
      evaluate(
        { sql: pipeline.Props.sql, streamId: binding.pipeline },
        {
          [stream.FQN]: { name: "incoming", streamId: "binding-id" },
          [sink.FQN]: { name: "iceberg" },
        },
      ).pipe(Effect.provide(inMemoryState())),
    );
    assert.deepEqual(resolved, {
      sql: "INSERT INTO iceberg SELECT * FROM incoming",
      streamId: "binding-id",
    });
  }
});

test("the production Alchemy entrypoint loads offline", async () => {
  const stack = await import("../alchemy.run.ts");
  assert.ok(stack.default);
});
