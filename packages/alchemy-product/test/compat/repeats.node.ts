import assert from "node:assert/strict";
import { test } from "node:test";
import { repeatFields } from "@waystone/protocol/contract";
import { MAX_ROWS } from "./basin.ts";
import { findRepeats, listed } from "./repeats.ts";
import { lake } from "./lake.ts";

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
