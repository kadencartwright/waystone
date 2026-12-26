import assert from "node:assert/strict";
import test from "node:test";
import { deflateSync, gzipSync } from "node:zlib";
import { Cause, Effect, Exit } from "effect";
import { decode, read } from "./decode.ts";

const now = Date.parse("2026-03-20T03:00:00Z");
const event = { event: "Played", distinct_id: "user-6" };
const keyed = { ...event, api_key: "write-key" };
function capture(
  body: unknown,
  headers: Record<string, string> = {},
  query = "",
) {
  const request = new Request("https://capture.example/i/v0/e/" + query, {
    method: "POST",
    headers,
    body:
      body instanceof Uint8Array ? body.slice() : typeof body === "string"
        ? body
        : JSON.stringify(body),
  });
  return decode(request, now);
}

async function invalid(
  body: unknown,
  status = 400,
  headers?: Record<string, string>,
  query?: string,
) {
  const error = await Effect.runPromise(
    Effect.flip(capture(body, headers, query)),
  );
  assert.equal(error.status, status);
  assert.doesNotMatch(error.message, /sensitive|write-key/);
}

test("browser array supports gzip-js and keeps nested data, credentials stay off events", async () => {
  const input = [
    {
      event: "$pageview",
      properties: {
        token: "write-key",
        distinct_id: "browser-1",
        $insert_id: "stable-id",
        groups: [
          { organization: "eventful", secret: "sensitive", $ip: "sensitive" },
        ],
        $session_id: "session",
        $ip: "sensitive",
        $device_id: "device",
      },
    },
    {
      event: "$identify",
      distinct_id: "user-6",
      properties: {
        token: "write-key",
        $anon_distinct_id: "browser-1",
        $set: { name: "Mira", password: "sensitive" },
        $set_once: { source: "landing" },
        $unset: "old_plan",
      },
    },
  ];
  const wire = gzipSync(JSON.stringify(input));
  const { events, key, rawBody } = await Effect.runPromise(
    capture(wire, {}, "?compression=gzip-js"),
  );
  assert.equal(key, "write-key");
  assert.deepEqual(Buffer.from(rawBody), wire);
  assert.doesNotMatch(JSON.stringify(events), /sensitive|write-key/);
  const [view, identify] = events;
  assert.equal(view.uuid, "stable-id");
  assert.equal(view.distinctId, "browser-1");
  assert.equal(view.identified, false);
  assert.deepEqual(view.properties.groups, [{ organization: "eventful" }]);
  assert.equal(view.properties.$session_id, "session");
  assert.equal(view.properties.$device_id, "device");
  assert.equal(identify.anonymousId, "browser-1");
  assert.equal(identify.identified, true);
  assert.deepEqual(identify.set, { name: "Mira" });
  assert.deepEqual(identify.setOnce, { source: "landing" });
  assert.deepEqual(identify.unset, ["old_plan"]);
  assert.equal(identify.properties.$set, undefined);
});

test("server SDK accepts compressed batch, bearer, options and session fields", async () => {
  const uuid = crypto.randomUUID();
  const batch = [
    {
      ...event,
      uuid: uuid.toUpperCase(),
      session_id: "s",
      window_id: "w",
      timestamp: "2026-03-20T02:56:00.123Z",
      properties: { $user_id: "user-6", $is_server: true },
      options: { process_person_profile: true },
    },
    {
      ...event,
      event: "$create_alias",
      properties: { alias: 42, distinct_id: "user-6" },
    },
  ];
  for (const [enc, compress] of [
    ["gzip", gzipSync],
    ["deflate", deflateSync],
  ] as const) {
    const { events } = await Effect.runPromise(
      capture(compress(JSON.stringify({ batch })), {
        "content-encoding": enc,
        authorization: "Bearer write-key",
        "PostHog-Request-Timestamp": "2026-03-20T02:57:00Z",
      }),
    );
    assert.equal(events[0].uuid, uuid);
    assert.equal(events[0].timestamp, now - 59877);
    assert.equal(events[0].identified, true);
    assert.equal(events[0].properties.$session_id, "s");
    assert.equal(events[0].properties.$window_id, "w");
    assert.equal(events[1].alias, "42");
  }
});

test("legacy form handles URL-encoded base64 and UTF-8", async () => {
  const body = JSON.stringify({ ...event, event: "記録 🎶", distinct_id: 10 });
  const form = new URLSearchParams({
    data: Buffer.from(body).toString("base64"),
    compression: "base64",
  }).toString();
  const {
    events: [row],
  } = await Effect.runPromise(
    capture(
      form,
      { "content-type": "application/x-www-form-urlencoded" },
      "?token=write-key",
    ),
  );
  assert.equal(row.event, "記録 🎶");
  assert.equal(row.distinctId, "10");
  assert.match(row.uuid, /^[0-9a-f-]{36}$/);
});

test("merges explicit profile fields, ignores implicit links and respects processing opt-out", async () => {
  const {
    events: [first, second],
  } = await Effect.runPromise(
    capture(
      [
        {
          ...event,
          $set: { paid: true },
          $set_once: { first: "start" },
          $unset: ["team"],
          properties: {
            $set: { paid: false, source: "signup" },
            $unset: ["team", "old"],
            $anon_distinct_id: "untrusted",
            alias: "extra",
            $is_identified: true,
          },
        },
        {
          ...event,
          $set: { paid: true },
          properties: { $process_person_profile: false, $unset: "plan" },
        },
      ],
      { "X-API-Key": "write-key", "Content-Type": "text/plain" },
    ),
  );
  assert.equal(first.identified, true);
  assert.equal(first.alias, undefined);
  assert.equal(first.anonymousId, undefined);
  assert.deepEqual(first.set, { paid: true, source: "signup" });
  assert.deepEqual(first.setOnce, { first: "start" });
  assert.deepEqual(first.unset, ["team", "old"]);
  assert.equal(second.processProfile, false);
  assert.deepEqual(second.set, {});
  assert.deepEqual(second.unset, []);
});

test("clock skew uses sent_at unless explicitly disabled or a historical batch", async () => {
  const stamp = "2026-03-20T02:50:00.000+00:00";
  const batch = [
    { ...event, timestamp: stamp, offset: 50 },
    { ...event, timestamp: stamp, properties: { $ignore_sent_at: true } },
    { ...event, offset: 5000 },
    event,
  ];
  const envelope = {
    api_key: "write-key",
    sent_at: "2026-03-20T02:55:00Z",
    batch,
  };
  const { events } = await Effect.runPromise(capture(envelope));
  assert.deepEqual(
    events.map((e) => e.timestamp),
    [now - 300000, now - 600000, now - 5000, now],
  );
  const result = await Effect.runPromise(
    capture({ ...envelope, historical_migration: true }),
  );
  assert.equal(result.events[0].timestamp, now - 600000);
  const signed = await Effect.runPromise(
    capture(envelope, {
      "X-Waymark-Signature": "proven-by-handler",
      "PostHog-Request-Timestamp": "2026-03-20T02:59:59Z",
    }),
  );
  assert.equal(signed.events[0].timestamp, events[0].timestamp);
});

test("rejects mixed credentials across all envelope and event positions", async () => {
  await invalid(event, 401);
  await invalid(keyed, 400, { "X-Project-Key": "sensitive" });
  await invalid(keyed, 400, {}, "?api_key=write-key&api_key=sensitive");
  await invalid({
    api_key: "write-key",
    batch: [event, { ...event, properties: { token: "sensitive" } }],
  });
  await invalid([
    { ...event, api_key: "write-key" },
    { ...event, token: "sensitive" },
  ]);
  await invalid(keyed, 401, { authorization: "Basic sensitive" });
});

test("all-or-nothing validation blocks ambiguous identities, placeholders and unsafe merges", async () => {
  for (const distinct_id of [
    "guest",
    "NULL",
    "undefined",
    "NaN",
    "[object Object]",
    "true",
    "false",
    "distinct_id",
    " ",
    "\u0000",
    {},
    false,
    1.2,
    null,
    "x".repeat(401),
  ]) {
    await invalid({ ...keyed, distinct_id });
  }
  for (const bad of [
    { properties: { distinct_id: "other" } },
    { event: "$identify", properties: { $anon_distinct_id: "guest" } },
    { event: "$identify", properties: { $process_person_profile: false } },
    {
      event: "$identify",
      properties: { $anon_distinct_id: "d" },
      anon_distinct_id: "e",
    },
    {
      event: "$create_alias",
      properties: { alias: "same" },
      alias: "different",
    },
    { event: "$create_alias", properties: { alias: "user-6" } },
    { event: "$create_alias" },
    { event: "$merge_dangerously" },
    { properties: { $set: ["key"] } },
    { properties: { $process_person_profile: "false" } },
    { timestamp: "sensitive" },
    { timestamp: "2026-02-30T00:00:00Z" },
    { timestamp: now + 86400000 },
    { offset: "10" },
    { uuid: "" },
    { uuid: null },
    { properties: { $device_id: "\ud800" } },
    { properties: { $session_id: "a".repeat(401) } },
    { window_id: "\n" },
    { event: "" },
    { properties: [] },
  ])
    await invalid({
      api_key: "write-key",
      batch: [event, { ...event, ...bad }],
    });
});

test("malformed, oversized, deeply nested and overexpanded bodies fail without echoing input", async () => {
  await invalid('{"sensitive":');
  await invalid([keyed, null]);
  await invalid({ batch: [] });
  await invalid("broken", 400, { "Content-Encoding": "gzip" });
  await invalid("data=!!!!&compression=base64");
  await invalid(keyed, 415, {}, "?compression=lz64");
  await invalid(new Uint8Array([0xff, 0xfe]));
  await invalid("x".repeat(1048577), 413);
  await invalid(gzipSync("x".repeat(1048577)), 413, {
    "content-encoding": "gzip",
  });
  await invalid(Array(251).fill(keyed), 413);
  await invalid({ ...keyed, properties: { name: "🍊".repeat(33000) } }, 413);
  await invalid({
    ...keyed,
    properties: {
      data: Array.from({ length: 40 }).reduce<unknown>((v) => [v], null),
    },
  });
});

test("prototype and credential fields are removed recursively from event and profile data", async () => {
  const {
    events: [row],
  } = await Effect.runPromise(
    capture(
      '{"event":"played","api_key":"write-key","distinct_id":"one","properties":{"__proto__":{"known":true},"$set":{"a":{"constructor":"sensitive","Authorization":"sensitive","ip":"sensitive"}}}}',
    ),
  );
  assert.deepEqual(row.set, { a: {} });
  assert.deepEqual(row.properties, {});
});

test("attribution retains campaign fields while removing URL credentials and tokens", async () => {
  const url =
    "https://test:sensitive@site.example/watch?access_token=sensitive&utm_source=ad&code=sensitive#sensitive";
  const {
    events: [row],
  } = await Effect.runPromise(
    capture({
      ...keyed,
      properties: {
        $referrer: url,
        $current_url: url,
        $set_once: { $initial_current_url: url },
      },
    }),
  );
  const clean = "https://site.example/watch?utm_source=ad";
  assert.equal(row.properties.$referrer, clean);
  assert.equal(row.properties.$current_url, clean);
  assert.equal(row.setOnce.$initial_current_url, clean);
  assert.doesNotMatch(JSON.stringify(row), /sensitive/);
});

function v1(batch: unknown[]) {
  return decode(
    new Request("https://capture.example/i/v1/analytics/events/", {
      method: "POST",
      headers: { authorization: "Bearer write-key" },
      body: JSON.stringify({ batch, created_at: new Date(now).toISOString() }),
    }),
    now,
  );
}

function row(data: Record<string, unknown> = {}) {
  return {
    ...event,
    uuid: crypto.randomUUID(),
    timestamp: new Date(now).toISOString(),
    ...data,
  };
}

test("v1 isolates invalid rows and preserves the first result per UUID", async () => {
  const good = row();
  const bad = row({ event: "" });
  const last = row();
  const { events, drops, duplicateCounts } = await Effect.runPromise(
    v1([
      good,
      bad,
      { ...good, event: "later" },
      { ...good, uuid: good.uuid.toUpperCase() },
      { ...bad, event: "later valid copy" },
      last,
    ]),
  );
  assert.deepEqual(
    events.map((e) => e.uuid),
    [good.uuid, last.uuid],
  );
  assert.equal(events[0].event, "Played");
  assert.deepEqual(drops, [{ uuid: bad.uuid, details: "missing_event_name" }]);
  assert.deepEqual(duplicateCounts, { [good.uuid]: 2, [bad.uuid]: 1 });
  const legacy = await Effect.runPromise(capture([keyed, keyed]));
  assert.deepEqual(legacy.drops, []);
  assert.deepEqual(legacy.duplicateCounts, {});
});

test("v1 drops malformed events with safe details, including a fully invalid batch", async () => {
  const invalid = [
    row({ distinct_id: undefined }),
    row({ distinct_id: "🌏".repeat(51) }),
    row({ event: "x".repeat(201) }),
    row({ timestamp: "sensitive" }),
    row({ properties: [] }),
    row({ properties: { x: "s".repeat(131072) } }),
    row({ options: { process_person_profile: "no" } }),
    row({ event: "$identify", properties: { $anon_distinct_id: "guest" } }),
  ];
  const { events, drops } = await Effect.runPromise(v1(invalid));
  assert.equal(events.length, 0);
  assert.deepEqual(
    drops.map((d) => d.uuid),
    invalid.map((e) => e.uuid),
  );
  assert.deepEqual(
    drops.map((d) => d.details),
    [
      "missing_distinct_id",
      "distinct_id_too_large",
      "event_name_too_long",
      "invalid_event_timestamp",
      "malformed_event_properties",
      "event_too_big",
      "invalid_options",
      "malformed_event_properties",
    ],
  );
});

test("v1 rejects the entire request on missing or invalid UUID or mixed project keys, even for duplicates", async () => {
  const first = row();
  for (const other of [
    null,
    row({ uuid: undefined }),
    row({ uuid: "sensitive" }),
    row({ uuid: 42 }),
    { ...first, properties: { token: "sensitive" } },
    row({ event: "", api_key: "sensitive" }),
  ]) {
    const error = await Effect.runPromise(Effect.flip(v1([first, other])));
    assert.equal(error.status, 400);
    assert.doesNotMatch(error.message, /sensitive/);
  }
});

test("interrupting an in-flight body read cancels the source and releases the lock", async () => {
  let started!: () => void;
  const reading = new Promise<void>((resolve) => {
    started = resolve;
  });
  let cancelled = 0;
  const body = new ReadableStream<Uint8Array>(
    {
      pull() {
        started();
      },
      cancel() {
        cancelled++;
      },
    },
    { highWaterMark: 0 },
  );
  const controller = new AbortController();
  const result = Effect.runPromiseExit(read(body), {
    signal: controller.signal,
  });
  await reading;
  assert.equal(body.locked, true);
  controller.abort();
  const exit = await result;
  assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
  assert.equal(cancelled, 1);
  assert.equal(body.locked, false);
});

test("both advertised and streamed size limits release the reader even when upstream cancellation fails", async () => {
  const large = 1024 * 1024 + 1;
  for (const length of [0, large]) {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.enqueue(new Uint8Array(large));
        },
        cancel() {
          cancelled = true;
          throw new Error("sensitive stream details");
        },
      },
      { highWaterMark: 0 },
    );
    const failure = await Effect.runPromise(
      Effect.flip(read(body, { declaredLength: length })),
    );
    assert.equal(failure.status, 413);
    assert.equal(failure.message, "Request exceeds 1 MiB");
    assert.equal(cancelled, true);
    assert.equal(body.locked, false);
  }
});

test("a failed stream exposes a typed error without leaking upstream diagnostics", async () => {
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.error(new Error("sensitive stream details"));
    },
  });
  const error = await Effect.runPromise(Effect.flip(read(body)));
  assert.equal(error._tag, "DecodeError");
  assert.equal(error.status, 400);
  assert.equal(error.message, "Invalid capture payload");
  assert.equal(body.locked, false);
});
