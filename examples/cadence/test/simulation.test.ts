import assert from "node:assert/strict";
import { it } from "@alchemy.run/test";
import { compileForBasin } from "@alchemy.run/ontology/BasinView";
import { productBasinViewSchema } from "@waystone/alchemy-product/Contracts";
import { fixture, paid, roll, scope, verify } from "../sim/fixture.ts";
import { scenarios } from "../sim/scenarios.ts";
import { ui } from "../sim/ui.ts";

it("replays consent, stale reads, retries, and two delayed checkpoint sizes", async () => {
  const result = await scenarios(false);
  assert.equal(result.journey.ordinaryWrites, 0);
  assert.equal(result.retries.paidMemberships, 1);
  assert.equal(result.races.withdrawalStatus, 403);
  const pages = result.backlog.filter(({ rows }) => rows === 101);
  assert.deepEqual(
    pages.map(({ scans }) => scans),
    [2, 1],
  );
  const continuous = result.traffic.filter(({ rate }) => rate === 1);
  assert(continuous[0].depths[2] > continuous[0].depths[0]);
  assert.equal(continuous[1].depths[2], continuous[1].depths[0]);
});

it("renders the offer and paid state from real SDK responses without a flag refetch", async () => {
  assert.equal((await ui(1)).n, 1);
});

it("repairs just the missing subscription while the other stream keeps moving", async () => {
  using f = fixture();
  const listeners = ["first", "missing", "last"];
  for (const subject of listeners) await f.app.permission(subject, 0, "grant");
  await f.settle();
  const send = f.sink.send;
  const pages: unknown[][] = [];
  // An accepted stream batch publishes only part of its contents. No error reaches the caller.
  f.sink.send = async (lane, rows) => {
    if (lane === "events_v1") {
      pages.push(rows.map((row) => row.uuid));
      if (pages.length === 1)
        return send(
          lane,
          rows.filter((row) => row.uuid !== "missing"),
        );
    }
    return send(lane, rows);
  };
  for (const subject of listeners)
    await f.app.capture(paid(subject, subject, f.now()));
  await f.advance(0);
  const sdk = f.client("missing");
  await sdk.connect();
  assert.equal((await sdk.flags()).offline_downloads.value, true);
  await f.advance(roll);
  assert.equal((await f.app.recent()).length, 2);
  f.restart();
  await f.advance(verify - roll);
  assert.deepEqual(pages, [listeners, ["missing"]]);
  assert.deepEqual(await f.pending(), { events_v1: 3 });
  await f.app.permission("first", 1, "withdraw");
  assert.equal((await f.app.recent()).length, 1);
  await f.settle();
  assert.equal(await f.lake.head("events_v1"), "3");
  assert.equal(await f.lake.head("changes_v1"), "7");
  const result = await f.app.recent();
  assert.deepEqual(result.map((r) => r.subject).sort(), ["last", "missing"]);
  assert.equal(pages.length, 2);
});

it("blocks a withdrawn listener immediately while 1,000 grants delay the lake denial", async () => {
  const view = compileForBasin(
    { ...scope, namespace: "product" },
    ["uuid"],
    productBasinViewSchema,
  );
  assert.deepEqual(view.problems, []);
  for (const page of [100, 400]) {
    using f = fixture(page);
    await f.app.permission("leaving", 0, "grant");
    await f.settle();
    const sdk = f.client("leaving");
    await sdk.connect();
    await sdk.capture("PageViewed", { path: "/listen" });
    await f.advance(roll);
    assert.equal((await f.app.recent()).length, 1);
    for (let i = 0; i < 1000; i++)
      await f.app.permission("new-" + i, 0, "grant");
    await f.app.permission("leaving", 1, "withdraw");
    assert.equal((await f.app.recent()).length, 0);
    // A lake-only query still sees the old grant. Each full page needs one
    // verification cycle plus the coordinator's one millisecond re-arm.
    const wait = Math.floor(1000 / page) * (verify + 1) + roll;
    await f.advance(wait - 1);
    assert.equal((await f.query(view.sql)).length, 1);
    assert.equal((await f.app.recent()).length, 0);
    await f.advance(1);
    assert.deepEqual(await f.query(view.sql), []);
    await f.settle();
  }
});
