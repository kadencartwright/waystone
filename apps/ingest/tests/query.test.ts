import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { URL } from "node:url";
import { eventFields, identityFields } from "@waystone/protocol/contract";
import { demo, eventually, local } from "./local.ts";

import { table } from "@waystone/protocol/testing/lake";

test("logical events survive sink retries, later account links and matching IDs in another project", async (t) => {
  const other = { id: "other", key: "other-write-key" };
  const { send, sink, dispose } = await local([demo, other]);
  t.after(dispose);
  const visit = {
    event: "visit",
    uuid: "same",
    distinct_id: "device",
    properties: { path: "/blog" },
  };
  const identify = {
    event: "$identify",
    uuid: "login",
    distinct_id: "account",
    properties: { $anon_distinct_id: "device", $set: { tier: "free" } },
  };
  const batch = [
    visit,
    {
      event: "$create_alias",
      uuid: "alias",
      distinct_id: "installation",
      properties: { alias: "device" },
    },
    {
      ...identify,
      properties: { ...identify.properties, $anon_distinct_id: "installation" },
    },
    {
      event: "$set",
      uuid: "paid",
      distinct_id: "account",
      properties: { $set: { tier: "paid" } },
    },
    { event: "later", uuid: "later", distinct_id: "device" },
    { event: "visit", uuid: "unlinked", distinct_id: "guest-device" },
  ];
  assert.equal((await send(batch)).status, 200);
  assert.equal((await send([visit, identify], other)).status, 200);
  await eventually(() => sink.events.length === batch.length + 2);

  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec("ATTACH ':memory:' AS waymark");
  const event = table(db, "events", eventFields);
  const identity = table(db, "identities", identityFields);
  const run = (name: string) =>
    db
      .prepare(
        readFileSync(new URL(`../sql/${name}.sql`, import.meta.url), "utf8"),
      )
      .all();
  const replay = sink.events.find(
    (e) => e.project_id === demo.id && e.uuid === visit.uuid,
  )!;
  // Simulate the same UUID accepted after the request deduplication window.
  event({ ...replay, ingest_version: 100, event: "changed" });
  event(replay);
  sink.events.forEach(event);
  // Only the intermediate alias has landed so far. A later event already
  // knows the account and must not regress to the old intermediate root.
  const isOld = (i: { project_id: string; ingest_version: number }) =>
    i.project_id === demo.id && i.ingest_version === 2;
  sink.identities.filter(isOld).forEach(identity);
  const partial = run("resolved_events");
  assert.equal(partial.find((r) => r.uuid === "later")?.person_id, "account");
  assert.equal(
    partial.find((r) => r.uuid === "same" && r.project_id === demo.id)
      ?.person_id,
    "installation",
  );

  // Commit both tables independently, including repeated profile and link rows.
  for (const i of [...sink.identities].reverse()) {
    identity(i);
    identity(i);
  }
  const rows = run("resolved_events");
  assert.equal(rows.length, batch.length + 2);
  const original = rows.find(
    (r) => r.project_id === demo.id && r.uuid === visit.uuid,
  )!;
  assert.equal(original.event, "visit");
  assert.equal(original.distinct_id, "device");
  assert.equal(original.person_id_at_ingest, "device");
  assert.equal(original.is_identified_at_ingest, 0);
  assert.equal(original.person_id, "account");
  assert.equal(original.is_identified, 1);
  assert.equal(original.properties_json, '{"path":"/blog"}');
  assert.equal(original.person_properties_json, '{"tier":"paid"}');
  assert.equal(original.profile_version, 4);
  assert.equal(
    rows.find((r) => r.project_id === other.id && r.uuid === visit.uuid)
      ?.person_properties_json,
    '{"tier":"free"}',
  );
  assert.equal(
    rows.find((r) => r.uuid === "unlinked")?.person_properties_json,
    null,
  );
  const counts = run("reconcile").find((r) => r.project_id === demo.id)!;
  assert.equal(counts.logical_events, batch.length);
  assert.equal(counts.physical_rows, batch.length + 2);
  assert.equal(counts.extra_copies, 2);
  assert.equal(counts.reused_uuids, 1);
});
