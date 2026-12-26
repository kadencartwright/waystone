import assert from "node:assert/strict";
import { BasinProviderLocal } from "@alchemy.run/cloudflare/Basin/Local";
import { AppendOutbox, statement } from "@alchemy.run/cloudflare/D1/AppendOutbox";
import * as Domain from "@alchemy.run/domain";
import { Vault, VaultTest } from "@alchemy.run/domain/Vault";
import { localFaults } from "@alchemy.run/test/LocalFaults";
import { browser } from "@waystone/alchemy-product/Browser";
import { mount } from "@waystone/alchemy-product/Cloudflare/Mount";
import {
  ProductCoordinator,
  type Lake,
} from "@waystone/alchemy-product/Cloudflare/ProductCoordinator";
import { schemas, scopeKey } from "@waystone/alchemy-product/Contracts";
import { localDatabase } from "@waystone/alchemy-product/Local";
import { AnalyticsMcp, checkToolSchemaDrift } from "@waystone/alchemy-product/Mcp";
import { Subject, type ErasureStage } from "@waystone/alchemy-product/Privacy";
import * as Effect from "effect/Effect";
import * as S from "effect/Schema";
import {
  alarmHandler,
  DeliveryPending,
  account,
  columns,
  created,
  device,
  DocViewed,
  eraseDemo,
  explorer,
  host,
  purposes,
  ReportsApi,
  settings,
} from "../src/product.ts";

const owner = account("42"),
  member = device("42");
const origin = "https://docs.test";
function fixture() {
  const db = localDatabase(),
    clock = localFaults(Date.now());
  const lake = BasinProviderLocal({ schemas, now: clock.now });
  let due = Infinity;
  const alarm = {
    async arm(at: number) {
      due = Math.min(due, at);
    },
    async wake() {
      clock.checkpoint();
      due = clock.now();
    },
  };
  const restart = (sink: Lake = lake) =>
    ProductCoordinator(db, settings, sink, alarm, "preArmedPermit", clock.now);
  const app = restart();
  const client = browser((path, init) => {
    const req = new Request(origin + path, init);
    req.headers.set("origin", origin);
    return mount(settings, app, req, { operator: false, subject: member });
  });
  return {
    db,
    lake,
    clock,
    app,
    restart,
    client,
    get due() {
      return due;
    },
    async fire(sink: Lake = lake) {
      assert(Number.isFinite(due));
      clock.advance(due - clock.now());
      due = Infinity;
      try {
        await alarmHandler(db, sink, alarm.arm, clock.now)();
      } catch (error) {
        await alarm.arm(clock.now() + 1000); // platform retries failed alarms
        throw error;
      }
    },
    [Symbol.dispose]() {
      db.close();
      lake.close();
    },
  };
}

export async function volume() {
  using f = fixture();
  const { db, app, lake, client } = f;
  for (const id of [member, owner]) await app.permission(id, 0, "grant");
  await app.drain();
  await client.connect();
  const baseline = db.writes;
  for (let i = 0; i < 1000; i++) await client.capture(DocViewed.name, { path: "/quickstart" });
  assert.equal(client.size, 0);
  assert.equal(await lake.head("events_v1"), "1000");
  assert.equal(db.writes - baseline, 0);
  const page = AppendOutbox(scopeKey(settings), "events_v1").page("lake", 100);
  const at = Date.now() + 1;
  for (let i = 0; i < 50; i++) await app.capture(created("key-" + i, at + i));
  const [pending, receipts] = await db.batch([page, statement("SELECT * FROM capture_receipts")]);
  assert.equal(pending.length, 50);
  assert.equal(receipts.length, 50);
  assert.deepEqual(
    new Set(pending.map((r) => r.logical_id)),
    new Set(receipts.map((r) => r.digest)),
  );
  assert.equal(await lake.head("events_v1"), "1000");
  await app.drain();
  assert.equal(await lake.head("events_v1"), "1050");
  assert.equal((await app.recent()).filter((r) => r.event === "ApiKeyCreated").length, 50);
}

export async function recovery() {
  using f = fixture();
  const { app, clock, db, lake } = f;
  await app.permission(owner, 0, "grant");
  await f.fire();
  clock.inject("reset");
  const event = created("lost", clock.now());
  await app.capture(event);
  assert.equal(f.due, clock.now() + 10000);
  assert.equal(await lake.head("events_v1"), "0");
  const page = AppendOutbox(scopeKey(settings), "events_v1").page("lake", 10);
  assert.equal((await db.batch([page]))[0].length, 1);
  const crash: Lake = {
    ...lake,
    async send(table, rows) {
      await lake.send(table, rows);
      clock.checkpoint();
    },
  };
  clock.inject("reset");
  await assert.rejects(f.fire(crash), /Object reset/);
  assert.equal(await lake.head("events_v1"), "1");
  assert.equal((await db.batch([page]))[0].length, 1);
  for (let i = 0; i < 8 && Number.isFinite(f.due); i++) await f.fire();
  assert.equal(f.due, Infinity);
  assert.equal((await db.batch([statement("SELECT * FROM append_log")]))[0].length, 0);
  assert.deepEqual(
    (await f.restart().recent()).map((r) => r.uuid),
    ["lost"],
  );
  assert.equal(await lake.head("events_v1"), "1");
  const scans = lake.scans;
  for (let hour = 0; hour < 24; hour++) {
    clock.advance(3600000);
    assert(f.due > clock.now());
  }
  assert.equal(lake.scans - scans, 0);
}

export async function identity() {
  using f = fixture();
  const { app, db, client } = f;
  assert.notEqual(member, owner);
  for (const id of [member, owner, account("other")]) await app.permission(id, 0, "grant");
  await client.connect();
  await client.capture(DocViewed.name, { path: "/" });
  await app.capture(created("first", 1));
  await app.drain();
  assert.deepEqual(new Set((await app.recent()).map((r) => r.person_id)), new Set([member, owner]));
  await app.capture(created("link", 2), { member });
  await assert.rejects(app.capture(created("conflict", 3, account("other")), { member }), {
    status: 409,
  });
  const [receipts, events] = await db.batch([
    statement("SELECT * FROM capture_receipts WHERE uuid='conflict'"),
    statement("SELECT * FROM append_log WHERE lane='events_v1'"),
  ]);
  assert.equal(receipts.length, 0);
  assert.equal(events.length, 1);
  await app.drain();
  assert.deepEqual(
    (await app.recent()).map((r) => r.person_id),
    [owner, owner, owner],
  );
  await app.permission(owner, 1, "withdraw");
  assert.deepEqual(await app.recent(), []);
  await assert.rejects(app.permission(owner, 1, "grant"), /Stale/);
  await assert.rejects(app.capture(created("late", 4)), { status: 403 });
}

export async function erasure() {
  using f = fixture();
  const { app, db } = f;
  const clock = localFaults();
  for (const purpose of purposes) {
    if (purpose !== "analytics") await app.permission(owner, 0, "grant", purpose);
  }
  await assert.rejects(app.capture(created("early", 0)), { status: 403 });
  await app.permission(owner, 0, "grant");
  await app.capture(created("accepted", 1), {
    traits: { plan: { op: "set", value: "free", at: 1 } },
  });
  await app.drain();
  assert.equal((await app.recent()).length, 1);
  await app.capture(created("in-flight", 2));
  const vault = await Effect.runPromise(Vault.pipe(Effect.provide(VaultTest)));
  const field = Domain.Sealed(S.String);
  const sealed = await Effect.runPromise(vault.seal(field, owner, "private"));
  let stage: ErasureStage | undefined;
  const journal = {
    load: async () => stage,
    checkpoint: async (_: string, next: ErasureStage) => {
      stage = next;
      clock.checkpoint();
    },
  };
  clock.inject("reset");
  await assert.rejects(eraseDemo(app, db, vault, journal), /reset/);
  assert.equal(stage, "blocked");
  assert.deepEqual(await app.recent(), []);
  await assert.rejects(eraseDemo(f.restart(), db, vault, journal), DeliveryPending);
  await f.restart().drain();
  assert.equal(await eraseDemo(f.restart(), db, vault, journal), "operationally_purged");
  assert.equal((await db.batch([statement("SELECT * FROM profiles")]))[0].length, 0);
  assert.equal((await Effect.runPromise(vault.open(field, sealed)))._tag, "None");
  for (const purpose of purposes) {
    assert.equal((await app.consent(owner, purpose))?.permission, "erase");
    await assert.rejects(app.permission(owner, 2, "grant", purpose), /terminal/);
  }
  // Even starting from a hypothetical completed rewrite, shredding is insufficient.
  for (const proof of [
    { kind: "shredded" },
    { kind: "physical", remainingCopies: 0, allSnapshotsScanned: false },
  ] as const) {
    const unexpected = async () => assert.fail("unexpected transition");
    assert.equal(
      await Subject.erase(owner, {
        load: async () => "current_lake_rewritten",
        checkpoint: unexpected,
        block: unexpected,
        purge: unexpected,
        verifyHistory: async () => proof,
      }),
      "current_lake_rewritten",
    );
  }
}

export async function reports() {
  using f = fixture();
  await f.app.permission(owner, 0, "grant");
  await f.app.capture(created("private-id", 1));
  await f.app.drain();
  assert.throws(() => AnalyticsMcp.serve(ReportsApi, { RecentCounts: ["event"] }), /count/);
  assert.throws(
    () =>
      checkToolSchemaDrift(S.Array(S.Struct({ event: S.String, count: S.Int, email: S.String })), [
        ...columns,
        "email",
      ]),
    /email/,
  );
  const web = host(f.app);
  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  });
  async function call(method: string, params: object, id?: number) {
    const response = await web.handler(
      new Request(origin + "/_product/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      }),
    );
    assert.equal(response.status, id ? 200 : 202);
    if (method === "initialize") {
      headers.set("mcp-session-id", response.headers.get("mcp-session-id")!);
      headers.set("mcp-protocol-version", "2025-11-25");
    }
    return response.text();
  }
  try {
    const rpc = await web.handler(
      new Request(origin + "/_product/rpc", {
        method: "POST",
        headers: { "content-type": "application/ndjson" },
        body:
          JSON.stringify({
            _tag: "Request",
            id: "1",
            tag: "RecentEvents",
            payload: { input: {} },
            headers: [],
          }) + "\n",
      }),
    );
    assert.equal(JSON.parse(await rpc.text()).exit.value[0].uuid, "private-id");
    await call(
      "initialize",
      {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "docs", version: "1" },
      },
      1,
    );
    await call("notifications/initialized", {});
    const tools = JSON.parse(await call("tools/list", {}, 2)).result.tools;
    assert.equal(tools.length, 1);
    const result = JSON.parse(
      await call("tools/call", { name: tools[0].name, arguments: { input: {} } }, 3),
    );
    assert.deepEqual(result.result.structuredContent.value, [{ event: "ApiKeyCreated", count: 1 }]);
    assert(!JSON.stringify(result).includes("private-id"));
  } finally {
    await web.dispose();
  }
  const original = globalThis.WebSocket;
  let sockets = 0;
  try {
    globalThis.WebSocket = new Proxy(original, {
      construct() {
        sockets++;
        throw Error("unexpected WebSocket");
      },
    });
    const ui = explorer().session(settings.tenant, "operator");
    assert(!("watch" in ui.RecentEvents));
    assert.equal(sockets, 0);
  } finally {
    globalThis.WebSocket = original;
  }
}
