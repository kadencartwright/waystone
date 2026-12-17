import assert from "node:assert/strict";
import test from "node:test";
import { Identities, type FoldedRow } from "../src/fold.ts";
import { foldRun, members, visible } from "../src/foldRun.ts";
import { lake } from "./lake.ts";
import {
  capture,
  compare,
  facts,
  hostile,
  reseed,
  rnd,
  wellFormed,
} from "./identity-streams.ts";

test("runs that load only the IDs they touch match the Journal, late and repeated facts included", async () => {
  reseed(41);
  let late = 0;
  for (let stream = 0; stream < 120; stream++) {
    const events = stream % 2 ? hostile(80) : wellFormed(300);
    const all = facts(events);
    const byId = new Map(events.map((e) => [e.uuid, e]));
    // Most facts land in the order they were received. Some land many steps
    // later, and some are appended twice by a retried request.
    const landing = all.map((f, i) => ({
      f,
      at: i + (rnd() < 0.08 ? 1 + Math.floor(rnd() * 60) : 0),
    }));
    for (const { f } of [...landing])
      if (rnd() < 0.05)
        landing.push({
          f: { ...f, received_at_ms: f.received_at_ms + 3 },
          at: f.received_at_ms + 5,
        });
    landing.sort((a, b) => a.at - b.at);
    const db = lake();
    const table: FoldedRow[] = [];
    const now = all.length + 100;
    const run = async () => {
      const result = await foldRun(db.query, {
        project: "p",
        now,
        limit: 1 + Math.floor(rnd() * 25),
      });
      // The next run starts only after these rows are visible.
      for (const row of result.rows) db.add.identities(row);
      table.push(...result.rows);
      return result.facts.length;
    };
    for (let i = 0; i < landing.length; i++) {
      db.add.identity_facts(landing[i].f);
      if (rnd() < 0.15) await run();
    }
    while (await run());

    const decisions = table.filter((row) => row.kind === "decision");
    assert.equal(
      decisions.length,
      all.length,
      "every fact is decided exactly once",
    );
    const applied = decisions.map((row) => byId.get(row.fact_id)!);
    if (applied.some((e, i) => i > 0 && e.uuid < applied[i - 1].uuid)) late++;
    compare(applied, table, Identities.from(table));
    db.close();
  }
  assert.ok(
    late > 60,
    "most streams must apply some fact out of receive order",
  );
});

test("a run never ranks the whole identities table", async () => {
  const db = lake();
  for (const f of facts([
    capture(1, {
      event: "$identify",
      distinctId: "user",
      anonymousId: "device",
      identified: true,
    }),
    capture(2, {
      event: "$create_alias",
      distinctId: "user",
      alias: "o'brien",
      identified: true,
    }),
  ]))
    db.add.identity_facts(f);
  const { rows } = await foldRun(db.query, { project: "p", now: 10 });
  assert.deepEqual(
    rows.filter((row) => row.kind === "link").map((row) => row.distinct_id),
    ["device", "o'brien"],
  );
  for (const sql of db.queries.filter((q) => q.includes("ROW_NUMBER")))
    assert.match(sql, /JOIN wanted w ON w.distinct_id = m.distinct_id/);
  // The service returns 500 rows to a query that does not say otherwise.
  for (const sql of db.queries.filter((q) => !/(MAX|COUNT)\(/.test(q)))
    assert.match(sql, /LIMIT \d+$/);
  for (const sql of db.queries) assert.match(sql, /project_id = 'p'/);
  db.close();
});

test("a fact that lands after the lookback window is left alone", async () => {
  const db = lake();
  const [old, fresh] = facts([
    capture(1, {
      event: "$identify",
      distinctId: "a",
      anonymousId: "device",
      identified: true,
    }),
    capture(2, {
      event: "$identify",
      distinctId: "b",
      anonymousId: "device",
      identified: true,
    }),
  ]);
  db.add.identity_facts({ ...old, received_at_ms: 1_000 });
  db.add.identity_facts({ ...fresh, received_at_ms: 900_000 });
  const { facts: taken } = await foldRun(db.query, {
    project: "p",
    now: 1_000_000,
    lookbackMs: 500_000,
  });
  assert.deepEqual(
    taken.map((f) => f.distinct_id),
    ["b"],
  );
  db.close();
});

test("a project name cannot carry SQL", async () => {
  await assert.rejects(
    foldRun(async () => [], { project: "p' OR 1=1 --", now: 1 }),
  );
});

test("a run takes fewer facts when their state would not fit one answer", async () => {
  const db = lake();
  const events = Array.from({ length: 40 }, (_, i) =>
    capture(i + 1, { distinctId: "user-" + i, set: { n: i } }),
  );
  for (const f of facts(events)) db.add.identity_facts(f);
  let asked = 0;
  const result = await foldRun(
    async (sql) => {
      // Pretend the first two answers hit the row limit.
      if (sql.includes("wanted") && asked++ < 2)
        return Array.from({ length: 10_000 }, () => ({}));
      return db.query(sql);
    },
    { project: "p", now: 100 },
  );
  assert.equal(result.facts.length, 10);
  assert.equal(result.more, true);
  db.close();
});

test("a run counts as visible only when every one of its rows is", async () => {
  const db = lake();
  for (const f of facts([
    capture(1, {
      event: "$identify",
      distinctId: "user",
      anonymousId: "device",
      identified: true,
    }),
    capture(2, { distinctId: "user", set: { plan: "pro" } }),
  ]))
    db.add.identity_facts(f);
  const run = await foldRun(db.query, { project: "p", now: 10, version: 7 });
  assert.deepEqual([run.from, run.to, run.more], [7, 9, false]);
  for (const row of run.rows.slice(1)) {
    db.add.identities(row);
    db.add.identities(row);
  }
  assert.equal(await visible(db.query, "p", run), run.rows.length - 1);
  db.add.identities(run.rows[0]);
  assert.equal(await visible(db.query, "p", run), run.rows.length);
  db.close();
});

test("erasure covers an account's devices and claims, never someone else's", async () => {
  const db = lake();
  const identify = (seq: number, distinctId: string, anonymousId: string) =>
    capture(seq, {
      event: "$identify",
      distinctId,
      anonymousId,
      identified: true,
    });
  for (const f of facts([
    identify(1, "user", "phone"),
    identify(2, "other", "tablet"),
    identify(3, "user", "tablet"),
  ]))
    db.add.identity_facts(f);
  for (const row of (await foldRun(db.query, { project: "p", now: 10 })).rows)
    db.add.identities(row);
  // Claimed since the last run, so nothing has linked it yet.
  for (const f of facts([identify(4, "user", "laptop")]))
    db.add.identity_facts(f);
  assert.deepEqual(await members(db.query, "p", "user"), {
    linkedTo: undefined,
    ids: ["user", "laptop", "phone"],
  });
  assert.equal((await members(db.query, "p", "phone")).linkedTo, "user");
  assert.deepEqual((await members(db.query, "p", "stranger")).ids, [
    "stranger",
  ]);
  db.close();
});
