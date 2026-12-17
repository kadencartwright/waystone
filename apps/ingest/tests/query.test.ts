import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { URL } from "node:url";
import { demo, local } from "./local.ts";

test("logical events survive repeated requests, later account links and matching IDs in another project", async (t) => {
  const other = {
    id: "other",
    key: "other-write-key",
    adminKey: "other-admin-key-".repeat(3),
  };
  const { send, sink, fold, lake, dispose } = await local([demo, other]);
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
  const run = (name: string) =>
    lake.db
      .prepare(
        readFileSync(new URL(`../sql/${name}.sql`, import.meta.url), "utf8"),
      )
      .all();
  // Before the hourly fold every ID is its own person, and nothing is lost.
  const early = run("resolved_events");
  assert.equal(early.length, batch.length + 2);
  assert.equal(early.find((r) => r.uuid === "later")?.person_id, "device");

  // The same request again, minutes later, and the same rows again.
  const replay = sink.events[0];
  lake.add.events({ ...replay, received_at_ms: replay.received_at_ms + 9e5 });
  lake.add.events(replay);
  await fold();
  await fold(other);
  for (const i of [...sink.identities].reverse()) lake.add.identities(i);

  const rows = run("resolved_events");
  assert.equal(rows.length, batch.length + 2);
  const find = (uuid: string, project = demo.id) =>
    rows.find((r) => r.project_id === project && r.uuid === uuid)!;
  const original = find("same");
  assert.equal(original.event, "visit");
  assert.equal(original.distinct_id, "device");
  assert.equal(original.person_id, "account");
  assert.equal(original.is_identified, 1);
  assert.equal(original.properties_json, '{"path":"/blog"}');
  assert.equal(original.person_properties_json, '{"tier":"paid"}');
  assert.equal(find("later").person_id, "account");
  assert.equal(
    find("same", other.id).person_properties_json,
    '{"tier":"free"}',
  );
  assert.equal(find("unlinked").person_properties_json, null);
  const counts = run("reconcile").find((r) => r.project_id === demo.id)!;
  assert.equal(counts.logical_events, batch.length);
  assert.equal(counts.physical_rows, batch.length + 2);
  assert.equal(counts.extra_copies, 2);
  assert.equal(counts.repeated_events, 1);
});
