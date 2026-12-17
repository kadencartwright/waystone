import assert from "node:assert/strict";
import { test } from "node:test";
import { repeatFields } from "@waystone/protocol/contract";
import { MAX_ROWS } from "../src/basin.ts";
import { findRepeats, listed } from "../src/repeats.ts";
import { lake } from "./lake.ts";
import { demo, local, signed } from "./local.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const start = 100 * DAY;
type Lake = Pick<ReturnType<typeof lake>, "add">;

// One delivery of an event, and when queries say it was stored.
function deliver(
  { add }: Lake,
  uuid: string,
  received: number,
  { stored = received, source = "server", project = "demo" } = {},
) {
  add.events(
    {
      project_id: project,
      source,
      subject: "",
      uuid,
      event: "Visit",
      distinct_id: "d",
      is_identified: false,
      session_id: "",
      device_id: "",
      occurred_at_ms: received,
      received_at_ms: received,
      properties_json: "{}",
    },
    stored,
  );
}
const find = (db: ReturnType<typeof lake>, now: number, after?: number) =>
  findRepeats(db.query, { project: "demo", now, after });
const uuids = (found: Awaited<ReturnType<typeof find>>) =>
  found!.repeats.map((r) => r.source + ":" + r.uuid).sort();

test("lists what was stored more than once, per project and source", async (t) => {
  const db = lake();
  t.after(db.close);
  for (const id of ["once", "twice", "thrice"]) deliver(db, id, start);
  deliver(db, "twice", start + 1);
  deliver(db, "thrice", start + 1);
  deliver(db, "thrice", start + 2);
  // The same ID from elsewhere is another event.
  deliver(db, "once", start, { source: "public" });
  deliver(db, "once", start, { project: "other" });
  deliver(db, "elsewhere", start, { project: "other" });
  deliver(db, "elsewhere", start, { project: "other" });
  const found = await find(db, start + HOUR);
  assert.deepEqual(uuids(found), ["server:thrice", "server:twice"]);
  assert.equal(found!.complete, true);
  assert.equal(found!.more, false);
});

test("vouches only for rows that have had time to become visible", async (t) => {
  const db = lake();
  t.after(db.close);
  deliver(db, "a", start);
  deliver(db, "a", start + HOUR);
  const early = await find(db, start + HOUR + MINUTE);
  assert.deepEqual(early!.repeats, []);
  assert.ok(early!.through < start + HOUR);
  const later = await find(db, start + 2 * HOUR, early!.through);
  assert.deepEqual(uuids(later), ["server:a"]);
  assert.ok(later!.through >= start + HOUR);
  // Nothing new to vouch for.
  assert.equal(await find(db, start + 2 * HOUR, later!.through), undefined);
});

test("finds a retry up to a week after the first copy, and rows that appeared late", async (t) => {
  const db = lake();
  t.after(db.close);
  deliver(db, "week", start);
  deliver(db, "week", start + 7 * DAY - HOUR);
  const after = start + 7 * DAY - 2 * HOUR;
  assert.deepEqual(uuids(await find(db, start + 7 * DAY, after)), [
    "server:week",
  ]);
  // Stored before the last cutoff, but not visible when it was checked.
  deliver(db, "late", after - 23 * HOUR);
  deliver(db, "late", after - 22 * HOUR);
  assert.deepEqual(uuids(await find(db, start + 7 * DAY, after)), [
    "server:late",
    "server:week",
  ]);
});

test("goes by when copies arrived, however long ago they were received", async (t) => {
  const db = lake();
  t.after(db.close);
  const now = start + 60 * DAY;
  // A month of history that was imported this morning, with one request sent twice.
  deliver(db, "old", start, { stored: now - 5 * HOUR });
  deliver(db, "old", start + 1, { stored: now - 4 * HOUR });
  assert.deepEqual(uuids(await find(db, now, now - 2 * DAY)), ["server:old"]);
});

test("a full page is not complete, and the next one goes on from there", async (t) => {
  const db = lake();
  t.after(db.close);
  db.db.exec("BEGIN");
  for (let i = 0; i < MAX_ROWS + 5; i++)
    for (let copy = 0; copy < 2; copy++) deliver(db, "e" + i, start + copy);
  const first = await find(db, start + HOUR);
  assert.equal(first!.repeats.length, MAX_ROWS);
  assert.equal(first!.complete, false);
  assert.equal(first!.more, true);
  for (const row of first!.repeats)
    db.add.repeats({
      project_id: "demo",
      kind: "event",
      ...row,
      through_ms: 0,
      batch: 4,
    });
  db.db.exec("COMMIT");
  assert.equal(await listed(db.query, "demo", 4), MAX_ROWS);
  assert.equal(await listed(db.query, "demo", 5), 0);
  assert.equal(await listed(db.query, "other", 4), 0);
  const second = await find(db, start + HOUR);
  assert.equal(second!.repeats.length, 5);
  assert.equal(second!.complete, true);
});

test("a project without events has nothing to vouch for, and a long pause is caught up in steps", async (t) => {
  const db = lake();
  t.after(db.close);
  assert.equal(await find(db, start), undefined);
  deliver(db, "a", start);
  deliver(db, "a", start + 7 * DAY + HOUR);
  const now = start + 20 * DAY;
  let after: number | undefined;
  const steps: number[] = [];
  const seen: string[] = [];
  for (let more = true; more;) {
    const found = await find(db, now, after);
    steps.push((after = found!.through));
    seen.push(...uuids(found));
    more = found!.more;
  }
  assert.equal(steps.length, 3);
  assert.equal(steps.at(-1), now - 15 * MINUTE);
  // The copies fell into different steps. Looking twice does no harm.
  assert.deepEqual([...new Set(seen)], ["server:a"]);
  await assert.rejects(findRepeats(db.query, { project: "x' OR 1=1 --", now }));
});

// Marks in the order they were sent.
const marks = (sink: Awaited<ReturnType<typeof local>>["sink"]) =>
  sink.repeats.filter((r) => r.kind === "mark").map((r) => r.through_ms);

test("a mark is sent only after the rows it vouches for can be read", async (t) => {
  const { admin, sink, lake, dispose } = await local();
  t.after(dispose);
  const now = Date.now();
  deliver(lake, "a", now - 3 * HOUR);
  deliver(lake, "a", now - 2 * HOUR);
  assert.equal((await admin("repeats")).state, "started");
  assert.deepEqual(marks(sink), [0]);
  sink.held.add("repeats");
  const found = await admin("repeats");
  assert.equal(found.state, "listed");
  assert.equal(found.repeats, 1);
  assert.deepEqual(await admin("repeats"), {
    state: "waiting",
    seen: 0,
    expected: 1,
  });
  // Waiting sends nothing again and vouches for nothing.
  assert.equal(sink.repeats.length, 2);
  assert.equal((await admin("status")).settled, null);
  sink.release();
  // The rows are visible, so this marks them and looks for more.
  const next = await admin("repeats");
  assert.equal(next.state, "listed");
  assert.equal(next.repeats, 0);
  assert.deepEqual(marks(sink), [0, found.through, next.through]);
  assert.ok((next.through as number) >= (found.through as number));
  const status = await admin("status");
  assert.equal(status.settled, next.through);
  assert.equal(status.listing, null);
  for (const row of sink.repeats)
    assert.deepEqual(Object.keys(row).sort(), Object.keys(repeatFields).sort());
  // The fold has its own progress.
  assert.equal(status.run, null);
  assert.equal(sink.identities.length, 0);
});

test("nothing is marked while there are more repeats than one page holds", async (t) => {
  const { admin, sink, lake, dispose } = await local();
  t.after(dispose);
  const at = Date.now() - 3 * HOUR;
  lake.db.exec("BEGIN");
  for (let i = 0; i < MAX_ROWS + 5; i++)
    for (let copy = 0; copy < 2; copy++) deliver(lake, "e" + i, at + copy);
  lake.db.exec("COMMIT");
  await admin("repeats");
  assert.equal((await admin("repeats")).repeats, MAX_ROWS);
  const rest = await admin("repeats");
  assert.equal(rest.repeats, 5);
  assert.deepEqual(marks(sink), [0]);
  const last = await admin("repeats");
  assert.deepEqual(marks(sink), [0, rest.through, last.through]);
});

test("rows that could not be sent are sent next time, before any mark", async (t) => {
  const { admin, sink, lake, dispose } = await local();
  t.after(dispose);
  const now = Date.now();
  deliver(lake, "a", now - 3 * HOUR);
  deliver(lake, "a", now - 2 * HOUR);
  await admin("repeats");
  sink.offline = true;
  await assert.rejects(admin("repeats"));
  sink.offline = false;
  assert.equal(sink.repeats.length, 1);
  await admin("repeats");
  assert.deepEqual(
    sink.repeats.map((r) => r.kind),
    ["mark", "event", "mark", "mark"],
  );
  assert.equal((await admin("status")).unsent, 0);
});

test("the hourly schedule lists repeats for every project, whatever the fold does", async (t) => {
  const { mf, sink, dispose } = await local();
  t.after(dispose);
  const worker = await mf.getWorker();
  await worker.scheduled({ cron: "0 * * * *" });
  assert.deepEqual(sink.repeats.map((r) => r.project_id).sort(), [
    demo.id,
    signed.id,
  ]);
});
