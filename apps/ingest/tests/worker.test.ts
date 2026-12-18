import assert from "node:assert/strict";
import { test } from "node:test";
import { createHmac } from "node:crypto";
import {
  denialFields,
  eventFields,
  identityFactFields,
  identityFields,
} from "@waystone/protocol/contract";
import { demo, signed, local, eventually } from "./local.ts";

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

test("capture appends rows, and the fold reconciles devices, aliases, stale traits and retries", async (t) => {
  const { send, sink, admin, fold, dispose } = await local();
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
  // Nothing at capture knows whether an event was seen before.
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await send({ batch });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { status: 1, accepted: 8 });
  }
  assert.equal((await send(batch[0], signed)).status, 200);
  await fold();
  for (const id of ["device-1", "device-2", "account", "old-install"]) {
    assert.deepEqual(await admin("resolve", demo, id), {
      distinct_id: id,
      person_id: "account",
      is_identified: true,
      properties: { source: "email", level: 2 },
    });
  }
  // The device stays with its first owner. The traits were never in dispute.
  assert.deepEqual((await admin("resolve", demo, "other")).properties, {
    level: 0,
  });
  assert.deepEqual(
    sink.identities
      .filter((i) => i.kind === "decision" && i.status === "conflict")
      .map((i) => i.fact_id),
    ["public:g", "public:h"],
  );
  await fold(signed);
  assert.equal(
    (await admin("resolve", signed, "device-1")).person_id,
    "device-1",
  );
  assert.equal(sink.events.length, 17);
  assert.equal(sink.events[0].session_id, "s1");
  assert.equal(sink.events[0].device_id, "d1");
  checkRows(eventFields, sink.events);
  checkRows(identityFactFields, sink.identity_facts);
  checkRows(identityFields, sink.identities);
  checkRows(denialFields, sink.denials);
});

test("only a value that differs becomes a row", async (t) => {
  const { send, sink, stored, dispose } = await local();
  t.after(dispose);
  const view = (n: number, $set: Record<string, unknown>, day = n) => ({
    uuid: "view-" + n,
    event: "$pageview",
    distinct_id: "user",
    timestamp: `2026-01-${String(day).padStart(2, "0")}T00:00:00Z`,
    properties: { $set, $set_once: { $initial_current_url: "/" + n } },
  });
  const rows = () => sink.identity_facts.map((f) => JSON.parse(f.set_json));
  const first = { plan: "free", $current_url: "/a", utm_source: "mail" };
  await send(view(1, first));
  // Another page with the same traits. SDKs send dozens of these a session.
  await send(view(2, { ...first, $current_url: "/b" }));
  await send([view(3, first), view(4, { ...first, $browser_version: 9 })]);
  assert.deepEqual(rows(), [first, { $browser_version: 9 }]);
  // A real change carries the page along.
  await send(view(5, { ...first, plan: "pro", $current_url: "/c" }));
  assert.deepEqual(rows()[2], { plan: "pro", $current_url: "/c" });
  // A device that was offline cannot undo it.
  await send(view(6, { plan: "free" }, 4));
  assert.equal(rows().length, 3);
  assert.deepEqual(await stored("user"), {
    $initial_current_url: "/1",
    plan: "pro",
    $current_url: "/c",
    utm_source: "mail",
    $browser_version: 9,
  });
  assert.deepEqual(await stored("nobody"), {});
});

test("a change is reported until the streams accept it, then never again", async (t) => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(tmpdir() + "/waymark-test-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const seen = {
    event: "popup closed",
    uuid: "closed",
    distinct_id: "member",
    properties: { $set: { popup_seen: true } },
  };
  const first = await local([demo], dir);
  try {
    first.sink.offline = true;
    const result = await first.send(seen);
    assert.equal(result.status, 503);
    assert.equal(result.headers.get("Retry-After"), "5");
    // Flags must not show the popup again, whatever happened to the rows.
    assert.deepEqual(await first.stored("member"), { popup_seen: true });
  } finally {
    await first.dispose();
  }
  const second = await local([demo], dir);
  t.after(second.dispose);
  // The client gave up on that request. The next one carries the change.
  const view = { event: "view", distinct_id: "member" };
  const same = { ...view, properties: { $set: { popup_seen: true } } };
  assert.equal((await second.send(same)).status, 200);
  assert.deepEqual(
    second.sink.identity_facts.map((f) => [f.fact_id, f.set_json]),
    [["public:closed:traits", '{"popup_seen":true}']],
  );
  await eventually(async () => {
    const before = second.sink.identity_facts.length;
    await second.send(same);
    return second.sink.identity_facts.length === before;
  });
});

test("conflicting claims on one device cannot combine two people", async (t) => {
  const { send, admin, fold, sink, dispose } = await local();
  t.after(dispose);
  const claims = ["alice", "bob"].map((id) => ({
    event: "$identify",
    uuid: id,
    distinct_id: id,
    properties: { $anon_distinct_id: "shared", $set: { id } },
  }));
  await Promise.all(
    Array.from({ length: 32 }, async (_, n) =>
      assert.equal((await send(claims[n % 2])).status, 200),
    ),
  );
  await fold();
  const winner = await admin("resolve", demo, "shared");
  assert.ok(["alice", "bob"].includes(String(winner.person_id)));
  assert.deepEqual(winner.properties, { id: winner.person_id });
  assert.equal(sink.identities.filter((i) => i.kind === "link").length, 1);
  const decided = sink.identities.filter((i) => i.kind === "decision");
  assert.equal(new Set(decided.map((i) => i.fact_id)).size, decided.length);
});

test("signed mode verifies unmodified bytes, browser origin and admin isolation", async (t) => {
  const { send, admin, fold, sink, mf, dispose } = await local([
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
  assert.equal(sink.attempts, 0);
  assert.equal((await send(mutation, signed, auth)).status, 200);
  await fold(signed);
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

test("a profile over its size limit keeps the event and the earlier traits", async (t) => {
  const { send, sink, mf, stored, dispose } = await local();
  t.after(dispose);
  const keys = (n: number) =>
    Object.fromEntries(
      Array.from({ length: 1500 }, (_, i) => [`${n}-${i}`, i]),
    );
  const big = (n: number) => ({
    uuid: "big-" + n,
    event: "x",
    distinct_id: "u",
    properties: { $set: keys(n) },
  });
  assert.equal((await send(big(1))).status, 200);
  const response = await mf.dispatchFetch(
    "https://example.invalid/i/v1/analytics/events",
    {
      method: "POST",
      headers: { authorization: "Bearer " + demo.key },
      body: JSON.stringify({
        batch: [
          {
            ...big(2),
            uuid: "0192780a-ce8a-71d1-87ce-07414128d003",
            timestamp: new Date().toISOString(),
          },
        ],
      }),
    },
  );
  const { results } = (await response.json()) as {
    results: Record<string, { result: string; details?: string }>;
  };
  assert.deepEqual(Object.values(results)[0], {
    result: "warning",
    details: "profile_limit",
  });
  assert.equal(sink.events.length, 2);
  assert.equal(Object.keys(await stored("u")).length, 1500);
});

test("a run waits until the previous run's rows can be read", async (t) => {
  const { send, admin, fold, sink, dispose } = await local();
  t.after(dispose);
  const identify = (id: string, device: string) => ({
    event: "$identify",
    distinct_id: id,
    properties: { $anon_distinct_id: device },
  });
  await fold();
  sink.held.add("identities");
  await send(identify("u", "a"));
  assert.equal((await admin("fold")).state, "folded");
  await send({
    event: "$create_alias",
    distinct_id: "w",
    properties: { alias: "u" },
  });
  // Folding now would not see that u already owns a device.
  assert.deepEqual(await admin("fold"), {
    state: "waiting",
    seen: 0,
    expected: 3,
  });
  const sent = sink.identities.length;
  assert.equal((await admin("fold")).state, "waiting");
  assert.equal(sink.identities.length, sent);
  sink.release();
  await fold();
  assert.equal((await admin("resolve", demo, "a")).person_id, "u");
  assert.equal((await admin("resolve", demo, "u")).person_id, "u");
  assert.equal((await admin("status")).run, null);
});

test("links stream carries only device links and waits for visibility before settling", async (t) => {
  const { send, admin, fold, sink, dispose } = await local();
  t.after(dispose);
  await fold();
  // Pure trait updates write to identities, never to links.
  const beforeLinks = sink.links.length;
  await send({
    event: "$set",
    distinct_id: "u",
    properties: { $set: { plan: "pro" } },
  });
  await fold();
  assert.equal(sink.links.length, beforeLinks);

  // A link writes to both identities and links, and waits until links can be read.
  sink.held.add("links");
  await send({
    event: "$identify",
    distinct_id: "u",
    properties: { $anon_distinct_id: "dev-1" },
  });
  assert.equal((await admin("fold")).state, "folded");
  assert.equal((await admin("fold")).state, "waiting");
  sink.release();
  await fold();
  assert.equal((await admin("status")).run, null);
  const links = sink.links.filter((row) => row.distinct_id !== "");
  assert.equal(links.length, 1);
  assert.equal(links[0].distinct_id, "dev-1");
  assert.equal(links[0].person_id, "u");
});

test("a fold that cannot send keeps its rows and sends them next time", async (t) => {
  const { send, admin, fold, sink, dispose } = await local();
  t.after(dispose);
  await fold();
  await send({
    event: "$identify",
    distinct_id: "u",
    properties: { $anon_distinct_id: "a" },
  });
  const before = sink.identities.length;
  sink.offline = true;
  await assert.rejects(admin("fold"));
  sink.offline = false;
  assert.equal(sink.identities.length, before);
  await fold();
  assert.equal(sink.identities.length, before + 3);
  assert.equal((await admin("resolve", demo, "a")).person_id, "u");
});

test("the hourly schedule folds every project", async (t) => {
  const { mf, sink, dispose } = await local();
  t.after(dispose);
  const worker = await mf.getWorker();
  await worker.scheduled({ cron: "0 * * * *" });
  assert.deepEqual(sink.identities.map((i) => i.project_id).sort(), [
    "demo",
    "signed",
  ]);
});

test("withdrawal and erasure stop capture, and an erased profile stays empty", async (t) => {
  const project = {
    ...demo,
    bridgeKey: "b".repeat(32),
    erasureKey: "e".repeat(32),
  };
  const { mf, send, sink, admin, fold, stored, dispose } = await local([
    project,
  ]);
  t.after(dispose);
  const post = async (route: string, body: unknown) => {
    const response = await mf.dispatchFetch(
      "https://test.invalid/internal/demo/" + route,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization:
            "Bearer " +
            (route === "batch" ? project.bridgeKey : project.erasureKey),
        },
        body: JSON.stringify(body),
      },
    );
    return { status: response.status, body: (await response.json()) as any };
  };
  const view = { event: "view", distinct_id: "user" };
  const consent = (allowEvents: boolean, revision: number) =>
    post("consent", { id: "user", allowEvents, revision });
  assert.equal((await consent(false, 2)).status, 200);
  assert.equal((await send(view)).status, 422);
  assert.equal(
    (await send([{ ...view, distinct_id: "else" }, view])).status,
    422,
  );
  // Checked at acceptance, before the withdrawal.
  const bridged = {
    uuid: "earlier",
    event: "view",
    distinct_id: "user",
    timestamp: Date.now() - 1000,
    properties: {},
    source: "server",
    subject: "a".repeat(64),
  };
  assert.equal((await post("batch", { batch: [bridged] })).status, 200);
  assert.equal((await consent(true, 1)).status, 409);
  assert.equal((await consent(false, 2)).status, 200);
  assert.equal((await consent(true, 3)).status, 200);
  assert.equal((await send(view)).status, 200);
  assert.deepEqual(
    sink.denials.map((d) => [d.distinct_id, d.reason, d.denied, d.revision]),
    [
      ["user", "consent", true, 1],
      ["user", "consent", false, 2],
    ],
  );

  await send([
    {
      event: "$identify",
      distinct_id: "user",
      properties: { $anon_distinct_id: "phone", $set: { email: "x" } },
    },
    { event: "$set", distinct_id: "phone", properties: { $set: { os: "y" } } },
  ]);
  await fold();
  assert.equal(
    (await post("erasure", { id: "phone", op: "prepare" })).status,
    409,
  );
  assert.equal(
    (await post("erasure", { id: "user", op: "purge" })).status,
    409,
  );
  for (let attempt = 0; attempt < 2; attempt++)
    assert.deepEqual(await post("erasure", { id: "user", op: "prepare" }), {
      status: 200,
      body: { ids: ["user", "phone"] },
    });
  assert.deepEqual((await post("erasure", { id: "user", op: "purge" })).body, {
    ids: ["user", "phone"],
  });
  for (const id of ["user", "phone"]) {
    assert.deepEqual(await stored(id), {});
    assert.equal((await send({ ...view, distinct_id: id })).status, 422);
  }
  assert.equal((await post("batch", { batch: [bridged] })).status, 422);
  assert.equal((await consent(true, 9)).status, 409);
  assert.equal((await admin("status")).erased, 2);
  // A request already past the check cannot bring the profile back.
  const late = { id: "late", seq: 0, event: "$set", identified: true, at: 1 };
  assert.deepEqual(
    await stored("user", demo, [
      { ...late, explicit: true, set: { email: "x" }, setOnce: {}, unset: [] },
    ]),
    { changes: [], refused: [] },
  );
});

test("v1 reports valid, duplicate, invalid and conflicting events by UUID", async (t) => {
  const { mf, admin, fold, dispose } = await local();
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
  // Who owns the device is decided later, by the fold.
  assert.equal(results[conflict.uuid].result, "ok");
  assert.equal((await submit([invalid])).results[invalid.uuid].result, "drop");
  await fold();
  assert.equal((await admin("resolve", demo, "visitor")).person_id, "alice");
});

test("late updates cannot resurrect removals and set_once keeps the first accepted value", async (t) => {
  const { send, admin, fold, stored, dispose } = await local();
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
  ]);
  assert.equal(result.status, 200);
  // The object and the folded profile apply the same rules.
  const check = async (expected: Record<string, unknown>) => {
    assert.deepEqual(await stored("device"), expected);
    await fold();
    const person = await admin("resolve", demo, "device");
    assert.deepEqual(person.properties, expected);
  };
  await check({ source: "email", flag: null });
  await send(trait(5, { $set_once: { plan: "new" } }));
  await send(trait(2, { $set: { plan: "very-old" } }));
  await check({ source: "email", flag: null, plan: "new" });
});

const set = (id: string, traits: Record<string, unknown>, at = Date.now()) => ({
  event: "$set",
  distinct_id: id,
  timestamp: new Date(at).toISOString(),
  properties: { $set: traits },
});

test("D1 has a change when capture answers, and repeats write nothing", async (t) => {
  const { db, send, stored, copied, dispose } = await local();
  t.after(dispose);
  const t0 = Date.now() - 60_000;
  assert.equal((await send(set("ann", { plan: "free" }, t0))).status, 200);
  assert.deepEqual(await copied("ann"), { plan: "free" });
  await send(set("ann", { plan: "pro" }, t0 + 1));
  await send(set("ann", { plan: "pro" }, t0 + 2));
  // Late, so it loses.
  await send(set("ann", { plan: "old" }, t0 - 1));
  assert.deepEqual(await copied("ann"), { plan: "pro" });
  const { results } = await db.prepare("SELECT * FROM profiles").all();
  assert.equal(results.length, 1);
  assert.equal(results[0].version, 2);
  assert.ok(!JSON.stringify(results).includes("ann"));
  // Many requests for one person at once still end on the same answer.
  await Promise.all(
    Array.from({ length: 12 }, (_, i) => send(set("ann", { ["k" + i]: i }))),
  );
  assert.equal(Object.keys((await copied("ann"))!).length, 13);
  assert.deepEqual(await copied("ann"), await stored("ann"));
});

test("capture survives a D1 outage and the object catches up by itself", async (t) => {
  const { db, sink, send, stored, copied, dispose } = await local();
  t.after(dispose);
  await send(set("bea", { plan: "free" }));
  await db.prepare("ALTER TABLE profiles RENAME TO away").run();
  assert.equal((await send(set("bea", { plan: "pro" }))).status, 200);
  assert.equal(sink.events.length, 2);
  assert.equal(sink.identity_facts.length, 2);
  await db.prepare("ALTER TABLE away RENAME TO profiles").run();
  assert.deepEqual(await copied("bea"), { plan: "free" });
  assert.deepEqual(await stored("bea"), { plan: "pro" });
  // Nobody calls the object again. Its alarm does.
  await eventually(async () => (await copied("bea"))?.plan === "pro", 30_000);
});

test("a late copy cannot replace a newer one", async (t) => {
  const { db, send, copied, dispose } = await local();
  t.after(dispose);
  await send(set("cat", { plan: "free" }));
  await db.prepare("UPDATE profiles SET version=9, traits='{}'").run();
  await send(set("cat", { plan: "pro" }));
  assert.deepEqual(await copied("cat"), {});
});

test("erasure removes the copy even while changes are arriving", async (t) => {
  const { mf, db, stored, copied, dispose } = await local();
  t.after(dispose);
  const objects = await mf.getDurableObjectNamespace("PROFILES");
  const door = (id: string) =>
    objects.get(objects.idFromName(demo.id + "\u001f" + id));
  const erase = (id: string) =>
    door(id).fetch("https://local.invalid/", { method: "DELETE" });
  const change = (id: string, n: number) =>
    stored(id, demo, [
      {
        id: "c" + n,
        seq: 0,
        event: "$set",
        identified: true,
        at: n,
        explicit: true,
        set: { email: n + "@example.com" },
        setOnce: {},
        unset: [],
      },
    ]);
  const ids = Array.from({ length: 10 }, (_, i) => "gone-" + i);
  await Promise.all(
    ids.flatMap((id) => [
      ...[1, 2, 3].map((n) => change(id, n)),
      erase(id),
      ...[4, 5].map((n) => change(id, n)),
    ]),
  );
  for (const id of ids) {
    assert.equal(await copied(id), null);
    assert.deepEqual(await stored(id), {});
  }
  // Erasure must not claim success while D1 still has the traits.
  await change("kept", 1);
  await db.prepare("ALTER TABLE profiles RENAME TO away").run();
  assert.equal((await erase("kept")).status, 503);
  await db.prepare("ALTER TABLE away RENAME TO profiles").run();
  assert.equal((await erase("kept")).status, 200);
  assert.equal(await copied("kept"), null);
});

test("a slow D1 cannot reorder copies or hold up capture", async (t) => {
  const { mf, copied, dispose } = await local();
  t.after(dispose);
  const objects = await mf.getDurableObjectNamespace("PROFILES");
  const call = (id: string, slow: string, plan?: string) =>
    objects
      .get(objects.idFromName(demo.id + "\u001f" + id))
      .fetch("https://local.invalid/?slow=" + slow, {
        method: plan ? "POST" : "DELETE",
        body: plan && JSON.stringify([traits(plan)]),
      });
  const traits = (plan: string) => ({
    id: plan,
    seq: 0,
    event: "$set",
    identified: true,
    at: 1,
    explicit: true,
    set: { plan },
    setOnce: {},
    unset: [],
  });
  // A flag check right after capture should see the change.
  await call("dan", "300", "pro");
  assert.deepEqual(await copied("dan"), { plan: "pro" });
  // The copy is still on its way when the erasure arrives.
  const copying = call("eve", "600", "pro");
  await new Promise((resolve) => setTimeout(resolve, 200));
  await Promise.all([copying, call("eve", "0")]);
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(await copied("eve"), null);
  // Capture stops waiting, and the copy still lands.
  const start = Date.now();
  await call("fay", "4000", "pro");
  assert.ok(Date.now() - start < 3500);
  assert.equal(await copied("fay"), null);
  await eventually(async () => (await copied("fay"))?.plan === "pro");
});
