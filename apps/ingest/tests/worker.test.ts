import assert from "node:assert/strict";
import { test } from "node:test";
import { createHmac } from "node:crypto";
import { demo, signed, local, eventually } from "./local.ts";
import { eventFields, identityFields } from "@waystone/protocol/contract";

function checkRows(
  schema: Record<string, string>,
  records: Record<string, unknown>[],
) {
  for (const row of records) {
    assert.deepEqual(Object.keys(row).sort(), Object.keys(schema).sort());
    for (const [k, t] of Object.entries(schema)) {
      if (t === "int64") assert.ok(Number.isSafeInteger(row[k]));
      else assert.equal(typeof row[k], t === "string" ? "string" : "boolean");
    }
  }
}

test("SQLite journal reconciles devices, aliases, stale traits, retries and project scoping", async (t) => {
  const { send, sink, admin, dispose } = await local();
  t.after(dispose);
  const batch = [
    {
      uuid: "a",
      event: "visit",
      distinct_id: "device-1",
      properties: {
        $process_person_profile: false,
        $session_id: "s1",
        $device_id: "d1",
      },
    },
    {
      uuid: "b",
      event: "$set",
      distinct_id: "device-1",
      properties: {
        $set_once: { source: "email" },
        $set: { level: 1, remove: true },
      },
    },
    {
      uuid: "c",
      event: "$create_alias",
      distinct_id: "device-1",
      properties: { alias: "old-install" },
    },
    {
      uuid: "d",
      event: "$identify",
      distinct_id: "account",
      properties: {
        $anon_distinct_id: "device-1",
        $set: { level: 2 },
        $set_once: { source: "invite" },
      },
    },
    {
      uuid: "e",
      event: "$identify",
      distinct_id: "account",
      properties: { $anon_distinct_id: "device-2", $unset: ["remove"] },
    },
    {
      uuid: "f",
      event: "late event",
      distinct_id: "device-1",
      timestamp: "2024-01-01T00:00:00Z",
      properties: { $set: { level: -1, remove: true } },
    },
    {
      uuid: "g",
      event: "$identify",
      distinct_id: "other",
      properties: { $anon_distinct_id: "device-1", $set: { level: 0 } },
    },
    {
      uuid: "h",
      event: "$create_alias",
      distinct_id: "other",
      properties: { alias: "account" },
    },
  ];
  const result = await send({ batch });
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), {
    status: 1,
    accepted: 8,
    duplicates: 0,
    conflicts: 2,
  });
  assert.deepEqual(await (await send({ batch })).json(), {
    status: 1,
    accepted: 0,
    duplicates: 8,
    conflicts: 2,
  });
  for (const id of ["device-1", "device-2", "account", "old-install"]) {
    assert.deepEqual(await admin("resolve", demo, id), {
      distinct_id: id,
      person_id: "account",
      is_identified: true,
      properties: { source: "email", level: 2 },
    });
  }
  assert.deepEqual((await admin("resolve", demo, "other")).properties, {});
  assert.equal(
    (await admin("resolve", signed, "device-1")).person_id,
    "device-1",
  );
  assert.equal((await send(batch[0], signed)).status, 200);
  await eventually(() => sink.events.length === 9);
  const events = sink.events.filter((e) => e.project_id === "demo");
  assert.equal(events[0].person_id, "device-1");
  assert.equal(events[0].session_id, "s1");
  assert.equal(events[0].device_id, "d1");
  assert.equal(events[5].person_id, "account");
  assert.deepEqual(
    events.map((e) => e.ingest_version),
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  assert.ok(
    sink.identities.some(
      (i) => i.distinct_id === "old-install" && i.person_id === "account",
    ),
  );
  checkRows(eventFields, sink.events);
  checkRows(identityFields, sink.identities);
});

test("concurrent UUID retries serialize, conflicting claims cannot combine two people", async (t) => {
  const { send, sink, admin, dispose } = await local();
  t.after(dispose);
  const claims = ["alice", "bob"].map((id) => ({
    event: "$identify",
    uuid: id,
    distinct_id: id,
    properties: { $anon_distinct_id: "shared", $set: { id } },
  }));
  const results = await Promise.all(
    Array.from({ length: 32 }, async (_, n) => {
      const res = await send(claims[n % 2]);
      assert.equal(res.status, 200);
      return (await res.json()) as { accepted: number; conflicts: number };
    }),
  );
  assert.equal(
    results.reduce((s, r) => s + r.accepted, 0),
    2,
  );
  assert.equal(
    results.filter((r) => r.accepted).reduce((s, r) => s + r.conflicts, 0),
    1,
  );
  assert.equal(
    results.reduce((s, r) => s + r.conflicts, 0),
    16,
  ); // Replays get the same warning.
  const winner = await admin("resolve", demo, "shared");
  assert.ok(["alice", "bob"].includes(String(winner.person_id)));
  assert.deepEqual(winner.properties, { id: winner.person_id });
  await eventually(() => sink.events.length === 2);
  assert.equal(sink.identities.filter((i) => i.kind === "link").length, 1);
});

test("signed mode verifies unmodified bytes, browser origin and admin isolation", async (t) => {
  const { send, admin, mf, dispose } = await local([
    demo,
    { ...signed, origins: ["https://app.test"] },
  ]);
  t.after(dispose);
  const mutation = {
    event: "$identify",
    distinct_id: "account",
    uuid: "known",
    properties: { $anon_distinct_id: "device" },
  };
  assert.equal((await send(mutation, signed)).status, 403);
  const signature = (ts: number) => {
    const mac = createHmac("sha256", signed.adminKey)
      .update("waymark-v1\nsigned\n" + ts + "\n" + JSON.stringify(mutation))
      .digest("hex");
    return { "x-waymark-signature": mac, "x-waymark-timestamp": String(ts) };
  };
  const auth = signature(Date.now());
  assert.equal(
    (await send(mutation, signed, signature(Date.now() - 301000))).status,
    403,
  );
  assert.equal(
    (await send({ ...mutation, distinct_id: "intruder" }, signed, auth)).status,
    403,
  );
  assert.equal((await send(mutation, signed, auth)).status, 200);
  assert.equal((await admin("resolve", signed, "device")).person_id, "account");
  const visit = {
    event: "view",
    distinct_id: "account",
    properties: { $is_identified: true },
  };
  assert.equal(
    (await send(visit, signed, { origin: "https://wrong.test" })).status,
    403,
  );
  assert.equal(
    (await send(visit, signed, { origin: "https://app.test" })).status,
    200,
  );
  assert.equal(
    (
      await send(
        { ...visit, properties: { $set: { email: "should not write" } } },
        signed,
      )
    ).status,
    403,
  );
  assert.equal(
    (
      await mf.dispatchFetch("https://test.invalid/admin/status", {
        headers: { Authorization: "Bearer " + signed.key },
      })
    ).status,
    403,
  );
  assert.equal(
    (await send(visit, { id: "unknown", key: "wrong" })).status,
    401,
  );
});

test("a rejected profile rolls back receipts, prior events, and links atomically", async (t) => {
  const { send, admin, dispose } = await local();
  t.after(dispose);
  const identify = {
    uuid: "first",
    event: "$identify",
    distinct_id: "u",
    properties: { $anon_distinct_id: "device" },
  };
  const tooManyKeys = Object.fromEntries(
    Array.from({ length: 3500 }, (_, i) => [i, i]),
  );
  assert.equal(
    (
      await send([
        identify,
        { event: "x", distinct_id: "u", properties: { $set: tooManyKeys } },
      ])
    ).status,
    413,
  );
  assert.equal((await admin("resolve", demo, "device")).person_id, "device");
  assert.equal((await admin("status")).batches, 0);
  assert.equal(
    ((await (await send(identify)).json()) as { accepted: number }).accepted,
    1,
  );
});

test("an accepted batch survives restart and partial sink failure with stable replay keys", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(tmpdir() + "/waymark-test-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = {
    event: "$identify",
    uuid: "retry",
    distinct_id: "member",
    properties: { $anon_distinct_id: "visitor" },
  };
  const first = await local([demo], dir);
  try {
    first.sink.offline = true;
    assert.equal((await first.send(input)).status, 200);
    await eventually(
      async () => (await first.admin("status")).consecutive_failures === 1,
    );
    const stalled = await first.admin("status");
    assert.equal(first.sink.attempts, 2);
    assert.equal(stalled.batches, 1);
    assert.equal(stalled.checkpoint, null);
    assert.ok(typeof stalled.next_alarm === "number");
    assert.ok(stalled.next_alarm <= Date.now() + 2_000);
  } finally {
    await first.dispose();
  }
  const second = await local([demo], dir);
  t.after(second.dispose);
  assert.equal(
    (await second.admin("resolve", demo, "visitor")).person_id,
    "member",
  );
  assert.deepEqual(await (await second.send(input)).json(), {
    status: 1,
    accepted: 0,
    duplicates: 1,
    conflicts: 0,
  });
  await second.admin("retry");
  await eventually(
    async () =>
      second.sink.events.length === 1 &&
      (await second.admin("status")).batches === 0,
  );
  const recovered = await second.admin("status");
  assert.equal(recovered.consecutive_failures, 0);
  assert.equal((recovered.checkpoint as { version: number }).version, 1);
  assert.deepEqual(second.sink.identities, first.sink.identities);
  assert.equal(second.sink.events[0].uuid, "retry");
  assert.equal(second.sink.events[0].ingest_version, 1);
  await second.send({ event: "view", uuid: "next", distinct_id: "visitor" });
  await eventually(() => second.sink.events.length === 2);
  assert.equal(second.sink.events[1].ingest_version, 2);
  assert.equal(second.sink.events[1].person_id, "member");
});

test("v1 reports valid, duplicate, invalid and conflicting events by UUID", async (t) => {
  const { mf, admin, dispose } = await local();
  t.after(dispose);
  const first = {
    event: "$identify",
    timestamp: new Date().toISOString(),
    uuid: crypto.randomUUID(),
    distinct_id: "alice",
    properties: { $anon_distinct_id: "visitor" },
  };
  const invalid = { ...first, event: "", uuid: crypto.randomUUID() };
  const conflict = { ...first, uuid: crypto.randomUUID(), distinct_id: "bob" };
  const submit = async (batch: unknown[]) => {
    const res = await mf.dispatchFetch(
      "https://example.invalid/i/v1/analytics/events",
      {
        method: "POST",
        headers: { authorization: "Bearer " + demo.key },
        body: JSON.stringify({ batch }),
      },
    );
    assert.equal(res.status, 200);
    return res.json() as Promise<{
      results: Record<string, { result: string }>;
    }>;
  };
  const { results } = await submit([first, first, invalid, conflict]);
  assert.deepEqual(results[first.uuid], {
    result: "ok",
    duplicates_dropped: 1,
  });
  assert.equal(results[invalid.uuid].result, "drop");
  assert.equal(results[conflict.uuid].result, "warning");
  assert.equal(
    (await submit([conflict])).results[conflict.uuid].result,
    "warning",
  );
  assert.equal((await submit([invalid])).results[invalid.uuid].result, "drop");
  assert.equal((await admin("resolve", demo, "visitor")).person_id, "alice");
});

test("late updates cannot resurrect removals and set_once keeps the first accepted value", async (t) => {
  const { send, admin, dispose } = await local();
  t.after(dispose);
  const trait = (day: number, properties: Record<string, unknown>) => ({
    event: "$set",
    distinct_id: "device",
    timestamp: "2026-01-0" + day + "T00:00:00Z",
    properties,
  });
  const result = await send([
    trait(3, {
      $set_once: { source: "email", flag: null },
      $set: { plan: "paid" },
    }),
    trait(2, { $set_once: { source: "ad", flag: 1 }, $set: { plan: "old" } }),
    trait(4, { $unset: "plan" }),
    trait(1, { $set_once: { plan: "free" } }),
    {
      event: "visit",
      distinct_id: "device",
      properties: { $is_identified: true },
    },
  ]);
  assert.equal(result.status, 200);
  const person = await admin("resolve", demo, "device");
  assert.equal(person.is_identified, true);
  assert.deepEqual(person.properties, { source: "email", flag: null });
  await send(trait(5, { $set_once: { plan: "new" } }));
  await send(trait(2, { $set: { plan: "very-old" } }));
  assert.deepEqual((await admin("resolve", demo, "device")).properties, {
    source: "email",
    flag: null,
    plan: "new",
  });
});

test("receipts survive three prior UTC days and prune older partitions", async (t) => {
  const { mf, send, admin, dispose } = await local([demo]);
  t.after(dispose);
  const namespace = await mf.getDurableObjectNamespace("JOURNALS");
  const journal = namespace.get(namespace.idFromName(demo.id));
  await journal.fetch("https://local.invalid/seed", { method: "POST" });
  const visit = { event: "visit", distinct_id: "user" };
  const result = await send([
    { ...visit, uuid: "protected" },
    { ...visit, uuid: "expired" },
  ]);
  assert.deepEqual(await result.json(), {
    status: 1,
    accepted: 1,
    duplicates: 1,
    conflicts: 0,
  });
  await admin("retry");
  await eventually(async () => {
    const res = await journal.fetch("https://local.invalid/info");
    return ((await res.json()) as { expired: number }).expired === 0;
  });
});
