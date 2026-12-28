import assert from "node:assert/strict";
import { statement } from "@alchemy.run/cloudflare/D1/AppendOutbox";
import { it } from "@alchemy.run/test";
import { mountOtlp } from "../src/Cloudflare/Mount.ts";
import { ProductCoordinator } from "../src/Cloudflare/ProductCoordinator.ts";
import { localDatabase } from "../src/Local.ts";
import {
  checkGuardrails,
  defineMetricCatalog,
  evaluateMetricContract,
  evaluateMetricSeries,
  measurementPlanDigest,
  rolloutMetricCatalog,
  selectMeasurementPlan,
  verifyMeasurementPlan,
} from "../src/MetricContract.ts";
import {
  createOtlpTraceHandler,
  decodeOtlpTraces,
  rolloutOtlpPolicy,
  toWaystoneBatch,
  type OtlpProjectedEvent,
} from "../src/Otlp.ts";

const revision = "b".repeat(64);
const visitor = "a".repeat(32);
const room = "c".repeat(32);

function makeOtlpPayload(
  spans: Record<string, unknown>[],
  serviceName = "workshop-rollout",
) {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: "service.name", value: { stringValue: serviceName } },
            { key: "host.name", value: { stringValue: "secret-internal-host" } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: "forge-gateway" },
            spans,
          },
        ],
      },
    ],
  };
}

function makeRolloutSpan(overrides: Record<string, unknown> = {}) {
  const baseAttrs = [
    { key: "revision", value: { stringValue: revision } },
    { key: "visitor", value: { stringValue: visitor } },
    { key: "audience", value: { stringValue: "sample" } },
    { key: "variant", value: { stringValue: "candidate" } },
    { key: "stage", value: { stringValue: "team" } },
    { key: "generation", value: { stringValue: "3" } },
    { key: "version", value: { stringValue: "2" } },
    // Unlisted sensitive attributes that must be stripped, never forwarded:
    { key: "http.url", value: { stringValue: "https://private.example/invite?token=secret" } },
    { key: "exception.message", value: { stringValue: "pg password leaked" } },
    { key: "cookie", value: { stringValue: "session=abc123" } },
  ];
  return {
    traceId: "1".repeat(32),
    spanId: "2".repeat(16),
    name: "exposure",
    startTimeUnixNano: "1766534400000000000",
    endTimeUnixNano: "1766534400013000000",
    status: { code: 1 },
    events: [{ name: "exception", attributes: [{ key: "raw", value: { stringValue: "nope" } }] }],
    attributes: baseAttrs,
    ...overrides,
  };
}

it("decodes allowlisted OTLP rollout spans, strips sensitive attributes and maps wire batches", () => {
  const policy = rolloutOtlpPolicy();
  const payload = makeOtlpPayload([
    makeRolloutSpan(),
    makeRolloutSpan({
      spanId: "3".repeat(16),
      name: "request",
      endTimeUnixNano: "1766534402001000000",
      status: { code: 2 },
    }),
    makeRolloutSpan({
      spanId: "4".repeat(16),
      name: "invite_created",
      attributes: [
        ...makeRolloutSpan().attributes,
        { key: "room", value: { stringValue: room } },
      ],
    }),
  ]);

  const events = decodeOtlpTraces(payload, policy);
  assert.equal(events.length, 3);

  const [exposure, req, invite] = events;
  assert.equal(exposure.source, "server");
  assert.equal(exposure.name, "rollout_exposure");
  assert.equal(exposure.subject, visitor);
  assert.equal(exposure.uuid, `otel:${"1".repeat(32)}:${"2".repeat(16)}`);
  assert.equal(exposure.at, 1766534400000);
  assert.equal(exposure.properties.durationMs, 13);
  assert.equal(exposure.properties.error, false);
  assert.equal(exposure.properties.scope, "live");
  assert.equal(exposure.properties.source, "rollout");
  assert.equal(exposure.properties.revision, revision);
  // Ensure unlisted attributes and resource/event metadata were never forwarded.
  assert.equal("http.url" in exposure.properties, false);
  assert.equal("exception.message" in exposure.properties, false);
  assert.equal("cookie" in exposure.properties, false);
  assert.equal("host.name" in exposure.properties, false);

  assert.equal(req.name, "rollout_request");
  assert.equal(req.properties.durationMs, 2001);
  assert.equal(req.properties.error, true);

  assert.equal(invite.name, "rollout_invite_created");
  assert.equal(invite.properties.room, room);

  const wire = toWaystoneBatch(events);
  assert.equal(wire[0].event, "rollout_exposure");
  assert.equal(wire[0].distinct_id, visitor);
  assert.equal(wire[0].timestamp, "2025-12-24T00:00:00.000Z");
});

it("rejects malformed, oversized, unauthorized, duplicate-attribute and out-of-policy OTLP requests", async () => {
  const policy = rolloutOtlpPolicy();
  const seen: OtlpProjectedEvent[] = [];
  const handle = createOtlpTraceHandler(
    policy,
    async (events) => {
      seen.push(...events);
    },
    { authorize: (req) => req.headers.get("x-internal") === "ok" },
  );

  const send = (body: string, init: { path?: string; method?: string; contentType?: string; auth?: string } = {}) =>
    handle(
      new Request("https://private.invalid" + (init.path ?? "/v1/traces"), {
        method: init.method ?? "POST",
        headers: {
          ...(init.contentType !== "" ? { "content-type": init.contentType ?? "application/json; charset=utf-8" } : {}),
          ...(init.auth !== "" ? { "x-internal": init.auth ?? "ok" } : {}),
        },
        body: init.method === "GET" ? undefined : body,
      }),
    );

  // HTTP guards
  assert.equal((await send("{}", { path: "/other" })).status, 404);
  assert.equal((await send("{}", { method: "GET" })).status, 405);
  assert.equal((await send("{}", { auth: "bad" })).status, 401);
  assert.equal((await send("{}", { contentType: "application/x-protobuf" })).status, 415);
  assert.equal((await send(JSON.stringify({ data: "x".repeat(270_000) }))).status, 413);

  // Payload validation guards
  const badPayloads = [
    { resourceSpans: [] },
    makeOtlpPayload([makeRolloutSpan()], "wrong-service"),
    makeOtlpPayload([makeRolloutSpan({ traceId: "0".repeat(32) })]),
    makeOtlpPayload([makeRolloutSpan({ spanId: "0".repeat(16) })]),
    makeOtlpPayload([makeRolloutSpan({ name: "unlisted_span" })]),
    makeOtlpPayload([makeRolloutSpan({ name: "invite_created" })]), // missing room
    makeOtlpPayload([makeRolloutSpan({ endTimeUnixNano: "1766534399000000000" })]), // end < start
    makeOtlpPayload([makeRolloutSpan({ status: { code: 9 } })]),
    makeOtlpPayload([
      makeRolloutSpan({
        attributes: [
          ...makeRolloutSpan().attributes,
          { key: "stage", value: { stringValue: "team" } }, // duplicate key
        ],
      }),
    ]),
    makeOtlpPayload(Array.from({ length: 31 }, (_, i) => makeRolloutSpan({ spanId: (i + 1).toString(16).padStart(16, "a") }))),
  ];
  for (const payload of badPayloads) {
    assert.equal((await send(JSON.stringify(payload))).status, 400);
  }
  assert.equal(seen.length, 0);

  // Valid request succeeds with standard OTLP empty JSON object
  const ok = await send(JSON.stringify(makeOtlpPayload([makeRolloutSpan()])));
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), {});
  assert.equal(seen.length, 1);

  // Sink failure returns 503 without leaking error text
  const failing = createOtlpTraceHandler(policy, async () => {
    throw new Error("internal database credentials");
  });
  const failRes = await failing(
    new Request("https://private.invalid/v1/traces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(makeOtlpPayload([makeRolloutSpan()])),
    }),
  );
  assert.equal(failRes.status, 503);
  const failText = await failRes.text();
  assert(!failText.includes("credentials"));
});

it("mounts OTLP onto ProductCoordinator with receipt deduplication, conflict rejection and consent gating", async () => {
  const db = localDatabase();
  const sent: Record<string, unknown>[] = [];
  let armed = 0;
  try {
    const app = ProductCoordinator(
      db,
      { project: "waystone", tenant: "local" },
      {
        sql: {
          queryBounded: async () => ({ rows: [], usage: {} }),
          sample: async () => ({ kind: "sample", rows: [] }),
        } as any,
        async send(_lane, rows) {
          sent.push(...rows);
        },
      },
      {
        arm: async () => {
          armed++;
        },
        wake: async () => {
          armed++;
        },
      },
      "repairSweep",
      () => 1766534401000,
    );

    const policy = rolloutOtlpPolicy();
    const failClosed = mountOtlp(policy, app);
    const skipUnconsented = mountOtlp(policy, app, { onUnconsented: "skipUnconsented" });

    const req = (payload: unknown) =>
      new Request("https://private.invalid/v1/traces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });

    const payload = makeOtlpPayload([makeRolloutSpan()]);

    // Unconsented visitor fails closed by default, or drops quietly when configured
    assert.equal((await failClosed(req(payload))).status, 403);
    assert.equal((await skipUnconsented(req(payload))).status, 200);

    // Grant consent, then deliver twice (retry must deduplicate cleanly)
    await app.permission(visitor, 0, "grant");
    assert.equal((await failClosed(req(payload))).status, 200);
    assert.equal((await failClosed(req(payload))).status, 200);

    // Same traceId:spanId with altered duration must fail with 409 conflict
    const tampered = makeOtlpPayload([
      makeRolloutSpan({ endTimeUnixNano: "1766534400099000000" }),
    ]);
    assert.equal((await failClosed(req(tampered))).status, 409);

    // Exactly one event row was appended to the outbox
    const [outbox] = await db.batch([
      statement("SELECT COUNT(*) AS count FROM append_log WHERE lane='events_v1'"),
    ]);
    assert.equal(Number(outbox[0].count), 1);
    assert(armed >= 1);
  } finally {
    db.close();
  }
});

it("validates declarative metric contracts, pins plan digests, enforces null-vs-zero ratios and checks guardrails", () => {
  const common = ["visitors", "sampled", "exposures", "requests", "errors", "slow"] as const;
  const roomsPlan = selectMeasurementPlan(
    rolloutMetricCatalog,
    [...common, "invites", "guests", "inviteConversion"],
    { id: "rooms", subject: "browser", policy: "standard" },
  );
  const homePlan = selectMeasurementPlan(rolloutMetricCatalog, common, {
    id: "home",
    subject: "browser",
    policy: "standard",
  });

  // Digest stability and drift detection
  const digest1 = measurementPlanDigest(roomsPlan);
  const reordered = selectMeasurementPlan(
    rolloutMetricCatalog,
    ["inviteConversion", "guests", "invites", ...common],
    { id: "rooms", subject: "browser", policy: "standard" },
  );
  assert.equal(digest1, measurementPlanDigest(reordered));
  assert.equal(verifyMeasurementPlan(roomsPlan, digest1), true);
  assert.equal(verifyMeasurementPlan(homePlan, digest1), false);

  // Ratio metric returns null (not 0) when denominator is 0, and exact fraction otherwise
  const zeroInvites = { visitors: 2, sampled: 1, exposures: 2, requests: 3, errors: 0, slow: 0, invites: 0, guests: 0 };
  const oneConverted = { visitors: 2, sampled: 1, exposures: 2, requests: 5, errors: 0, slow: 0, invites: 1, guests: 1 };
  const twoOfFive = { visitors: 6, sampled: 4, exposures: 7, requests: 12, errors: 1, slow: 2, invites: 5, guests: 2 };

  assert.equal(evaluateMetricContract(roomsPlan.metrics, "inviteConversion", zeroInvites), null);
  assert.equal(evaluateMetricContract(roomsPlan.metrics, "inviteConversion", oneConverted), 1);
  assert.equal(evaluateMetricContract(roomsPlan.metrics, "inviteConversion", twoOfFive), 0.4);

  // Reject corrupt ratios (guests > invites) and metrics not bound to the feature plan
  assert.throws(() =>
    evaluateMetricContract(roomsPlan.metrics, "inviteConversion", { invites: 1, guests: 2 }),
  );
  assert.throws(() =>
    evaluateMetricContract(roomsPlan.metrics, "inviteConversion", { invites: 0, guests: 1 }),
  );
  assert.throws(() =>
    evaluateMetricContract(homePlan.metrics, "inviteConversion", oneConverted),
  );

  // Selecting a ratio metric without its numerator/denominator fails validation
  assert.throws(() =>
    selectMeasurementPlan(rolloutMetricCatalog, ["visitors", "inviteConversion"], {
      id: "broken",
      subject: "browser",
    }),
  );

  // Catalog rejects excess properties and ratio-of-ratio definitions
  assert.throws(() =>
    defineMetricCatalog({
      bad: { role: "exposure", unit: "browsers", description: "x", extraField: 1 } as any,
    }),
  );
  assert.throws(() =>
    defineMetricCatalog({
      a: { role: "outcome", unit: "rooms", description: "a" },
      b: { role: "outcome", unit: "fraction", description: "b", numerator: "a", denominator: "a" },
      c: { role: "outcome", unit: "fraction", description: "c", numerator: "b", denominator: "a" },
    }),
  );

  // Series evaluation attaches bound definition & digest
  const series = evaluateMetricSeries(
    roomsPlan,
    "inviteConversion",
    [
      { stage: "employee", version: "1", variant: "candidate", ...zeroInvites },
      { stage: "team", version: "2", variant: "candidate", ...oneConverted },
    ],
    (r) => ({ stage: r.stage, version: r.version, variant: r.variant }),
  );
  assert.equal(series.digest, digest1);
  assert.deepEqual(series.values, [
    { stage: "employee", version: "1", variant: "candidate", value: null },
    { stage: "team", version: "2", variant: "candidate", value: 1 },
  ]);

  // Guardrail checks surface triggered error & latency metrics with thresholdMs
  assert.equal(checkGuardrails(roomsPlan, oneConverted).ok, true);
  const breached = checkGuardrails(roomsPlan, twoOfFive);
  assert.equal(breached.ok, false);
  assert.deepEqual(breached.triggered, [
    { id: "errors", value: 1 },
    { id: "slow", value: 2, thresholdMs: 2000 },
  ]);
});
