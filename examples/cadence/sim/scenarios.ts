import assert from "node:assert/strict";
import { compileForBasin } from "@alchemy.run/ontology/BasinView";
import { productBasinViewSchema } from "@waystone/alchemy-product/Contracts";
import { fixture, paid, roll, scope, verify } from "./fixture.ts";

const episode = { episode: "ep-2" };
const prompt = "post_episode_experience";
const hours = 3_600_000;

async function journey() {
  using f = fixture();
  const { app } = f;
  for (const subject of ["ana", "ben"])
    await app.permission(subject, 0, "grant");
  await f.settle();
  const original = f.client("ana"),
    otherDevice = f.client("ana"),
    control = f.client("ben");
  for (const c of [original, otherDevice, control]) {
    await c.connect();
    await c.flags();
    assert.equal(c.flag(prompt, ""), "standard-share");
  }
  const before = f.db.writes;
  for (let i = 0; i < 1000; i++)
    await original.capture("PlaybackHeartbeat", { ...episode, seconds: i });
  assert.equal(original.size, 0);
  const ordinaryWrites = f.db.writes - before;
  assert.equal(ordinaryWrites, 0);

  let decisions = 0;
  original.onFlags(() => {
    decisions++;
  });
  await original.capture("UpgradeModalInteracted", episode);
  assert.equal(original.flag(prompt, ""), "tailored-upgrade");
  assert.equal(decisions, 1);
  assert.equal(original.flag("offline_downloads", true), false);
  assert.equal(await f.lake.head("events_v1"), "0");
  assert.equal((await otherDevice.flags())[prompt].value, "tailored-upgrade");
  assert.equal((await control.flags())[prompt].value, "standard-share");
  const otherTenant = f.build("neighbor");
  assert.equal(
    (await otherTenant.evaluate("ana")).decisions[prompt].value,
    "standard-share",
  );
  for (let i = 1; i <= 3; i++) {
    await original.capture("EpisodeCompleted", episode);
    assert.equal(original.flag("streak_celebration_toast", false), i === 3);
  }
  await f.advance(roll - 1);
  assert.equal(await f.lake.head("events_v1"), "0");
  await f.advance(1);
  assert.equal(await f.lake.head("events_v1"), "1004");
  assert.equal((await otherTenant.recent()).length, 0);
  const session = (
    (await (await f.request("ana", "/_product/session")).json()) as {
      session: string;
    }
  ).session;
  const spoof = await f.request("ana", "/_product/e", {
    method: "POST",
    headers: { "x-product-session": session },
    body: JSON.stringify({
      uuid: "bad",
      name: "SubscriptionActivated",
      properties: { plan: "Pro" },
      at: f.now(),
    }),
  });
  assert.equal(spoof.status, 400);
  await f.advance(72 * hours - roll - 1);
  assert.equal((await original.flags()).streak_celebration_toast.value, true);
  await f.advance(1);
  assert.equal((await original.flags()).streak_celebration_toast.value, false);
  await f.advance(96 * hours - 1);
  assert.equal((await original.flags())[prompt].value, "tailored-upgrade");
  await f.advance(1);
  assert.equal((await original.flags())[prompt].value, "standard-share");
  const scans = f.lake.scans;
  for (let i = 0; i < 24; i++) {
    await f.advance(hours);
    await app.repair();
  }
  assert.equal(f.lake.scans, scans);
  return {
    ordinaryEvents: 1000,
    ordinaryWrites,
    observedBeforeCommit: true,
    visibilityDelayMs: roll,
    crossSession: true,
    tenantIsolated: true,
    expiredAtHours: [72, 168],
    spoofRejected: spoof.status,
    idleHours: 24,
    idleLakeQueries: f.lake.scans - scans,
  };
}

async function retries() {
  using f = fixture();
  await f.app.permission("a", 0, "grant");
  await f.settle();
  const ids: string[] = [];
  const sdk = f.client("a", async (path, init) => {
    const response = await f.request("a", path, init);
    if (path === "/_product/e") {
      ids.push(JSON.parse(String(init?.body)).uuid);
      if (ids.length === 1) throw Error("lost after commit");
    }
    return response;
  });
  await sdk.connect();
  await sdk.capture("UpgradeModalInteracted", episode);
  assert.equal(sdk.size, 1);
  await sdk.flush();
  assert.equal(sdk.size, 0);
  assert.equal(sdk.flag(prompt, ""), "tailored-upgrade");
  assert.equal(ids.length, 2);
  assert.equal(ids[0], ids[1]);
  assert.equal(
    (await f.inspect("SELECT count(*) n FROM audience_hits"))[0].n,
    1,
  );
  await f.advance(roll);
  assert.equal(await f.lake.head("events_v1"), "2");
  assert.equal((await f.app.recent()).length, 1);

  const order = paid("a", "order", f.now());
  await f.inspect(
    "CREATE TRIGGER abort_hit BEFORE INSERT ON audience_hits BEGIN SELECT RAISE(ABORT,'interrupted'); END",
  );
  await assert.rejects(f.app.capture(order), /interrupted/);
  assert.deepEqual(await f.pending(), {});
  await f.inspect("DROP TRIGGER abort_hit");
  f.restart();
  const requests = await Promise.all(
    Array.from({ length: 12 }, () => f.app.capture(order)),
  );
  assert.equal(requests.filter((r) => !r.replay).length, 1);
  assert.equal((await sdk.flags()).offline_downloads.value, true);
  await assert.rejects(
    f.app.capture({ ...order, properties: { plan: "other" } }),
    { status: 409 },
  );
  // Crash after stream acceptance, before the worker can confirm the page.
  const send = f.sink.send;
  f.sink.send = async (lane, rows) => {
    await send(lane, rows);
    throw Error("reset after send");
  };
  await assert.rejects(f.advance(0), /reset after send/);
  f.sink.send = send;
  f.restart();
  await f.app.repair();
  await f.settle();
  assert.equal(await f.lake.head("events_v1"), "3");
  const recent = await f.app.recent();
  assert.equal(recent.length, 2);
  assert(!JSON.stringify(recent).includes("never-export"));
  const membership = await f.inspect(
    "SELECT count(*) n FROM audience_members WHERE ref='paid_subscribers@1'",
  );
  assert.equal(membership[0].n, 1);
  await f.app.permission("a", 1, "withdraw");
  assert.equal((await f.app.recent()).length, 0);
  await sdk.capture("PageViewed", { path: "/" });
  assert.equal(sdk.size, 0);
  assert.equal(sdk.flag("offline_downloads", false), false);
  await f.settle();
  const view = compileForBasin(
    { ...scope, namespace: "product" },
    ["uuid"],
    productBasinViewSchema,
  );
  assert.deepEqual(view.problems, []);
  assert.deepEqual(await f.query(view.sql), []);
  return {
    lostResponsePhysicalRows: 2,
    lostResponseLogicalRows: 1,
    concurrentActivations: requests.length,
    paidMemberships: membership[0].n,
    crashRecovered: true,
    visibleAfterWithdrawal: 0,
  };
}

async function races() {
  using f = fixture();
  await f.app.permission("listener", 0, "grant");
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const client = f.client("listener", async (path, init) => {
    const response = await f.request("listener", path, init);
    if (path === "/_product/flags") {
      started.resolve();
      await release.promise;
    }
    return response;
  });
  await client.connect();
  const old = client.flags();
  await started.promise;
  await client.capture("UpgradeModalInteracted", episode);
  assert.equal(client.flag(prompt, ""), "tailored-upgrade");
  release.resolve();
  await old;
  assert.equal(client.flag(prompt, ""), "tailored-upgrade");

  const send = f.sink.send;
  f.sink.send = async (table, rows) => {
    await send(table, rows);
    await f.app.permission("listener", 1, "withdraw");
  };
  let status = 0;
  const withdrawing = f.client("listener", async (path, init) => {
    const r = await f.request("listener", path, init);
    status = r.status;
    return r;
  });
  await withdrawing.connect();
  await withdrawing.capture("EpisodeCompleted", episode);
  assert.equal(status, 403);
  assert.equal(withdrawing.size, 0);
  assert.deepEqual(
    await f.inspect(
      "SELECT * FROM audience_hits WHERE ref='binge_listeners@1'",
    ),
    [],
  );
  f.sink.send = send;
  await f.settle();
  assert.equal((await f.app.recent()).length, 0);
  return {
    staleReadIgnored: true,
    withdrawalStatus: status,
    staleQueued: withdrawing.size,
  };
}

async function queue() {
  using f = fixture();
  await f.app.permission("a", 0, "grant");
  await f.settle();
  let offline = true;
  const sdk = f.client("a", (path, init) =>
    offline && path === "/_product/e"
      ? Promise.resolve(new Response(null, { status: 503 }))
      : f.request("a", path, init),
  );
  await sdk.connect();
  for (let i = 0; i < 260; i++)
    await sdk.capture("PageViewed", { path: "/" + i });
  const queued = sdk.size;
  assert.equal(queued, 256);
  offline = false;
  await sdk.flush();
  assert.equal(sdk.size, 0);
  await f.advance(roll);
  assert.equal(await f.lake.head("events_v1"), String(queued));
  return {
    attemptedOffline: 260,
    queued,
    recovered: queued,
    overflow: 260 - queued,
  };
}

async function delivery(pageSize: number, rows: number) {
  using f = fixture(pageSize);
  for (let i = 0; i < rows; i++) await f.app.permission("v" + i, 0, "grant");
  const elapsedMs = await f.settle();
  assert.equal(await f.lake.head("changes_v1"), String(rows));
  assert.equal(f.lake.scans, Math.ceil(rows / pageSize));
  return { pageSize, rows, elapsedMs, scans: f.lake.scans };
}

// Each trusted capture creates one row per lane. Observe the heads at equal points
// in three consecutive cycles, then let all alarms finish without more traffic.
async function churn(pageSize: number, rate: number) {
  using f = fixture(pageSize);
  await f.app.permission("account", 0, "grant");
  await f.settle();
  const depths: number[] = [];
  const actionsPerCycle = (verify * rate) / 1000;
  for (let i = 0; i < 3 * actionsPerCycle; i++) {
    await f.app.capture(paid("account", "activation-" + i, f.now()));
    await f.advance(1000 / rate);
    if ((i + 1) % actionsPerCycle === 0) {
      const pending = await f.pending();
      assert.equal(pending.events_v1, pending.changes_v1);
      depths.push(pending.events_v1 ?? 0);
    }
  }
  const recoveryMs = await f.settle();
  assert.equal(await f.lake.head("events_v1"), String(actionsPerCycle * 3));
  assert.equal(
    await f.lake.head("changes_v1"),
    String(actionsPerCycle * 3 + 1),
  );
  return {
    pageSize,
    rate,
    activations: actionsPerCycle * 3,
    depths,
    recoveryMs,
  };
}

export async function scenarios(full: boolean) {
  const result = {
    journey: await journey(),
    retries: await retries(),
    races: await races(),
    offline: await queue(),
  };
  const backlog = [],
    traffic = [];
  for (const page of [100, 400]) {
    for (const rows of full ? [99, 100, 101, 1000, 5000] : [100, 101])
      backlog.push(await delivery(page, rows));
    for (const rate of full ? [0.1, 1, 5] : [0.1, 1])
      traffic.push(await churn(page, rate));
  }
  return { ...result, backlog, traffic };
}
