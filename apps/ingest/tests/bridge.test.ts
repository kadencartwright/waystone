import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { URL } from "node:url";
import type { CaptureRow, Fact } from "@waystone/protocol";
import { eventFields, factFields, identityFields } from "@waystone/protocol/contract";
import { table } from "@waystone/protocol/testing/lake";
import { signed, local, eventually } from "./local.ts";

const project = { ...signed, bridgeKey: "test-only-bridge-secret-".repeat(2) };
const other = {
  id: "other",
  key: "other-public-key",
  bridgeKey: "other-project-secret".repeat(2),
};
const now = Date.parse("2026-01-03T12:00:00Z");
const server: CaptureRow = {
  uuid: "order-1",
  event: "checkout",
  distinct_id: "device",
  timestamp: now,
  properties: { price: 2.5 },
  source: "server",
  subject: "a".repeat(64),
};
const exposure: Fact = {
  project_id: project.id,
  fact_id: "exp-1",
  kind: "exposure",
  subject: server.subject,
  unit: "b".repeat(64),
  version: 2,
  flag: "checkout-layout",
  variant: "red",
  experiment: "exp",
  metric: "",
  event_uuid: "",
  source: "server",
  design: "v1",
  detail: JSON.stringify({
    windowHours: 1,
    isGroup: false,
    group: "",
    unitKind: "person",
    validatedVersion: 2,
  }),
  occurred_at_ms: now,
  value: 0,
};

async function fixture() {
  const worker = await local([project, other]);
  const post = (
    route: string,
    body: unknown,
    headers: Record<string, string> = {},
    id = project.id,
  ) =>
    worker.mf.dispatchFetch(
      "https://test.invalid/internal/" + id + "/" + route,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + project.bridgeKey,
          ...headers,
        },
        body: JSON.stringify(body),
      },
    );
  return { ...worker, post };
}

test("private bridge scopes credentials, validates the whole request and rejects browser identity claims", async (t) => {
  const { post, admin, sink, dispose } = await fixture();
  t.after(dispose);
  const invalidHeaders: Record<string, string>[] = [
    { Authorization: "Bearer " + project.key },
    { Authorization: "Bearer " + project.adminKey },
    { Authorization: "Bearer " + other.bridgeKey },
    { "X-Project-Key": project.key },
    { "X-API-Key": project.key },
    { Origin: "https://client.test" },
    { "X-Waymark-Signature": "wrong" },
  ];
  for (const headers of invalidHeaders) {
    const result = await post("batch", { batch: [server] }, headers);
    assert.equal(result.status, 403);
    assert.equal(result.headers.has("Access-Control-Allow-Origin"), false);
  }
  assert.equal(
    (await post("batch", { batch: [server] }, {}, other.id)).status,
    403,
  );
  assert.equal(
    (await post("batch?api_key=evil", { batch: [server] })).status,
    403,
  );
  for (const row of [
    { uuid: undefined },
    { uuid: "\u001fserver" },
    { event: " " },
    { subject: "invalid" },
    { source: "public" },
    { project_id: "other" },
    { properties: { api_key: "unexpected" } },
    { timestamp: 1.2 },
    { source: "browser", event: "$identify" },
    { source: "browser", properties: { $set: { admin: true } } },
    { source: "browser", properties: { $is_identified: true } },
  ]) {
    const res = await post("batch", { batch: [server, { ...server, ...row }] });
    assert.equal(res.status, 400, JSON.stringify(row));
  }
  assert.equal((await admin("status", project)).batches, 0);
  for (const body of [
    { facts: [] },
    { facts: [exposure], api_key: project.key },
    { facts: [{ ...exposure, unknown: 1 }] },
    { facts: [exposure, { ...exposure, kind: "evaluation" }] },
    ...[
      { project_id: other.id },
      { unit: "raw-user-id" },
      { fact_id: "" },
      { value: "five" },
      { occurred_at_ms: 0.3 },
      { version: -1 },
      { flag: undefined },
    ].map((override) => ({ facts: [{ ...exposure, ...override }] })),
  ])
    assert.equal((await post("facts", body)).status, 400);
  assert.equal(sink.attempts, 0);
  sink.offline = true;
  assert.equal((await post("facts", { facts: [exposure] })).status, 503);
  assert.equal(sink.facts.length, 0);
  sink.offline = false;
  assert.equal((await post("facts", { facts: [exposure] })).status, 200);
  assert.deepEqual(sink.facts, [exposure]);
});

test("protected namespaces, identity conflicts and immutable participant attribution survive at-least-once delivery", async (t) => {
  const { post, send, sink, dispose } = await fixture();
  t.after(dispose);
  // A public row that arrives first must not claim the same receipt as a
  // browser session or a server. Properties cannot populate the trusted columns.
  assert.equal(
    (
      await send(
        {
          ...server,
          properties: { source: "server", subject: server.subject },
        },
        project,
      )
    ).status,
    200,
  );
  const browser = { ...server, source: "browser", event: "view" };
  const batch = [
    server,
    browser,
    { ...server, uuid: "too-early", timestamp: now - 1 },
    { ...server, uuid: "window-end", timestamp: now + 3600000 },
    { ...server, uuid: "other-subject", subject: "c".repeat(64) },
    {
      ...server,
      uuid: "login",
      distinct_id: "account",
      event: "$identify",
      timestamp: now + 1,
      subject: "c".repeat(64),
      properties: { $anon_distinct_id: "device", $set: { plan: "pro" } },
    },
  ];
  for (const attempt of [1, 2]) {
    const r = await post("batch", { batch });
    assert.equal(r.status, 200);
    const result = (await r.json()) as { accepted: number; duplicates: number };
    assert.equal(result.accepted, attempt === 1 ? batch.length : 0);
    assert.equal(result.duplicates, attempt === 2 ? batch.length : 0);
  }
  const collision = { ...batch[5], uuid: "conflict", distinct_id: "other" };
  for (let n = 0; n < 2; n++)
    assert.equal((await post("batch", { batch: [collision] })).status, 409);
  await eventually(() => sink.events.length === batch.length + 2);
  assert.deepEqual(
    sink.events
      .filter((r) => r.uuid === server.uuid)
      .map((r) => [r.source, r.subject]),
    [
      ["public", ""],
      ["server", server.subject],
      ["browser", server.subject],
    ],
  );
  const group = {
    ...exposure,
    experiment: "org",
    fact_id: "exp-2",
    unit: "e".repeat(64),
    detail: JSON.stringify({
      windowHours: 1,
      isGroup: true,
      group: "person",
      unitKind: "person",
      validatedVersion: 2,
    }),
  };
  const outcome = {
    ...group,
    kind: "outcome",
    metric: "revenue",
    event_uuid: server.uuid,
    value: 2.5,
    fact_id: "outcome-1",
    subject: "c".repeat(64),
    occurred_at_ms: now + 1000,
  };
  const facts = [
    exposure,
    group,
    outcome,
    { ...outcome, fact_id: "late", occurred_at_ms: now + 3600000 },
    { ...outcome, variant: "blue", fact_id: "wrong-arm" },
    { ...outcome, unit: "d".repeat(64), fact_id: "unassigned" },
    {
      ...exposure,
      kind: "release",
      unit: "",
      subject: "",
      fact_id: "published",
      detail: "",
    },
  ];
  for (let n = 0; n < 2; n++)
    assert.equal((await post("facts", { facts })).status, 200);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("ATTACH ':memory:' AS waymark");
  // Local stand-in for the Basin SQL scalar function.
  db.function(
    "json_get_int",
    (doc, key) => JSON.parse(String(doc))[String(key)],
  );
  db.function("json_get_bool", (doc, key) =>
    Number(JSON.parse(String(doc))[String(key)]),
  );
  const event = table(db, "events", eventFields),
    identity = table(db, "identities", identityFields),
    fact = table(db, "facts", factFields);
  const run = (name: string) =>
    db
      .prepare(
        readFileSync(
          new URL("../sql/" + name + ".sql", import.meta.url),
          "utf8",
        ),
      )
      .all();
  for (const e of sink.events) {
    event(e);
    event(e);
    event({ ...e, project_id: "other" });
  }
  for (const i of sink.identities) {
    identity(i);
    identity(i);
  }
  for (const f of sink.facts) fact(f);
  fact({ ...outcome, project_id: "other" });
  assert.equal(
    run("resolved_events").filter(
      (r) => r.project_id === project.id && r.uuid === server.uuid,
    ).length,
    3,
  );
  assert.equal(run("resolved_facts").length, facts.length + 1);
  const counts = run("reconcile_facts").find(
    (r) => r.project_id === project.id,
  )!;
  assert.equal(counts.extra_copies, facts.length);
  assert.equal(counts.conflicting_ids, 0);
  const timeline = run("flag_events");
  assert.equal(timeline.length, 2);
  assert.deepEqual(timeline.map((r) => r.source).sort(), ["browser", "server"]);
  for (const r of timeline) {
    assert.equal(r.uuid, server.uuid);
    assert.equal(r.current_person_id, "account");
    assert.equal(r.person_id_at_ingest, "device");
    assert.equal(r.unit, exposure.unit);
    assert.equal(r.variant, "red");
  }
  const results = run("experiment_outcomes");
  assert.equal(results.length, 1);
  assert.equal(results[0].observations, 1);
  assert.equal(results[0].raw_total, 2.5);
  fact({ ...outcome, value: 9 });
  assert.equal(
    run("reconcile_facts").find((r) => r.project_id === project.id)!
      .conflicting_ids,
    1,
  );
  assert.equal(run("experiment_outcomes").length, 0);
});
