import assert from "node:assert/strict";
import { compileForBasin } from "@alchemy.run/ontology/BasinView";
import type { FlagDecision } from "@waystone/alchemy-product/Browser";
import {
  productBasinViewSchema,
  type Lane,
} from "@waystone/alchemy-product/Contracts";
import { Insight } from "@waystone/alchemy-product/Insights";
import { funnel } from "../src/analytics/studio.ts";
import { fixture, paid, roll, scope, type Fixture } from "./fixture.ts";

export function stats(samples: number[]) {
  samples.sort((a, b) => a - b);
  const at = (p: number) =>
    Number((samples[Math.ceil(p * samples.length) - 1] ?? 0).toFixed(2));
  return {
    n: samples.length,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: at(1),
  };
}
type Activity = {
  listener: number;
  name: string;
  properties: Record<string, unknown>;
};
// Twenty actions in a wave. Lock → open → interact in three separate waves.
// Every hundred browser actions includes four completions and one upgrade intent.
function activity(
  i: number,
  listeners: number,
  matchingPercent: number,
): Activity {
  const block = Math.floor(i / 100);
  const offset = i % 100;
  const episode = { episode: "ep-2" };
  if (matchingPercent === 5) {
    const step = [0, 32, 64].indexOf(offset);
    if (step >= 0)
      return {
        listener: block % listeners,
        name: [
          "LockedEpisodeClicked",
          "UpgradeModalOpened",
          "UpgradeModalInteracted",
        ][step],
        properties: episode,
      };
    const completion = [10, 35, 60, 85].indexOf(offset);
    if (completion >= 0)
      return {
        listener: Math.floor((block * 4 + completion) / 3) % listeners,
        name: "EpisodeCompleted",
        properties: { episode: "ep-1" },
      };
  } else if ((i * 31) % 100 < matchingPercent) {
    return {
      listener: (i * 37) % listeners,
      name: i % 2 ? "UpgradeModalInteracted" : "EpisodeCompleted",
      properties: episode,
    };
  }
  return {
    listener: (i * 37) % listeners,
    name: i % 3 ? "PlaybackHeartbeat" : "PageViewed",
    properties:
      i % 3 ? { episode: "ep-1", seconds: i % 600 } : { path: "/listen" },
  };
}
const key = (subject: string, name: string, id: string) =>
  subject + "/" + name + "/" + id;

// Inspect *committed* SQLite stream rows in bounded pages. These are the actual
// rows passed into the optional offline Iceberg run, never the expected ledger.
async function reconcile(
  f: Fixture,
  lane: Lane,
  path?: string,
  expected?: Map<string, number>,
) {
  const writer = path
    ? Bun.file(path + "/" + lane + ".ndjson").writer()
    : undefined;
  let rows = 0,
    bytes = 0;
  try {
    while (true) {
      const page = await f.query(
        `SELECT * FROM product.${lane} WHERE rowid>${rows} ORDER BY rowid LIMIT 400`,
      );
      for (const row of page) {
        if (expected) {
          const id = key(
            String(row.subject),
            String(row.event),
            String(row.uuid),
          );
          const n = expected.get(id);
          if (!n) throw Error("Unexpected stream row: " + id);
          if (n === 1) expected.delete(id);
          else expected.set(id, n - 1);
        }
        // SQLite stores booleans as numbers. Restore the wire schema for Arrow.
        for (const name of ["is_identified", "denied"])
          if (typeof row[name] === "number") row[name] = !!row[name];
        const json = JSON.stringify(row);
        bytes += Buffer.byteLength(json);
        if (writer) writer.write(json + "\n");
        rows++;
      }
      if (page.length < 400) break;
    }
  } finally {
    if (writer) await writer.end();
  }
  if (expected) assert.equal(expected.size, 0, "unreconciled accepted events");
  return { rows, bytes };
}

// Recompute the real report as the two independent streams become visible.
// This workload uses distinct listeners in creation order and one payment each.
function reportObserver(f: Fixture) {
  const view = compileForBasin(
    { ...scope, namespace: "product" },
    ["event", "person_id", "occurred_at_ms"],
    productBasinViewSchema,
  );
  assert.deepEqual(view.problems, []);
  const scheduled: Record<string, number[]> = {
    LockedEpisodeClicked: [],
    UpgradeModalOpened: [],
    SubscriptionActivated: [],
  };
  const send = f.sink.send;
  f.sink.send = async (lane, rows) => {
    await send(lane, rows);
    if (lane === "events_v1")
      for (const row of rows)
        scheduled[String(row.event)]?.push(f.now() + roll);
  };
  return async () => {
    const spec = Insight.compile({ ...funnel, asOf: f.now() }, "sqlite");
    const points = await f.query(
      `WITH events AS (
        SELECT event, person_id AS user_id, occurred_at_ms AS timestamp FROM (${view.sql}) v
      ) SELECT * FROM (${spec.sql}) report`,
      3,
    );
    assert.equal(points.length, 3);
    for (const point of points)
      assert.equal(
        point.value,
        scheduled[String(point.label)].filter((t) => t <= f.now()).length,
      );
    return points.map((p) => p.value);
  };
}

export async function load(options: {
  full: boolean;
  paced: boolean;
  exportTo?: string;
  matchingPercent?: number;
  hour?: boolean;
}) {
  const { full, paced, exportTo, matchingPercent = 5, hour = false } = options;
  const primary = matchingPercent === 5;
  const listeners = full ? 5000 : 120;
  const stages = hour
    ? [[24, 3600]]
    : primary
      ? full
        ? [
            [500, 600],
            [1000, 60],
            [2000, 60],
            [4000, 60],
          ]
        : [
            [500, 12],
            [1000, 6],
          ]
      : [[500, full ? 60 : 4]];
  using f = fixture();
  const ledger = new Map<string, number>();
  let logical = 0,
    retries = 0,
    flagReads = 0,
    callbacks = 0,
    activations = 0;
  const errors: string[] = [];
  const people = Array.from({ length: listeners }, (_, n) => {
    const subject = "s" + n;
    let drop = false;
    let sentId = "";
    const sdk = f.client(subject, async (path, init) => {
      try {
        const response = await f.request(subject, path, init);
        if (!response.ok) throw Error(path + " status " + response.status);
        if (path === "/_product/flags") flagReads++;
        if (path === "/_product/e") {
          const { uuid, name } = JSON.parse(String(init?.body));
          const id = key(subject, name, uuid);
          ledger.set(id, (ledger.get(id) ?? 0) + 1);
          if (drop) {
            sentId = id;
            drop = false;
            return new Response(null, { status: 503 });
          }
          if (sentId && sentId !== id) throw Error("UUID changed on retry");
          sentId = "";
        }
        return response;
      } catch (e) {
        errors.push(String(e));
        throw e;
      }
    });
    const state = {
      subject,
      sdk,
      paid: false,
      interested: false,
      completions: 0,
      updates: 0,
      dropOnce: () => {
        drop = true;
      },
      check(d: Record<string, FlagDecision>) {
        assert.equal(
          d.post_episode_experience.value,
          state.interested ? "tailored-upgrade" : "standard-share",
        );
        assert.equal(d.streak_celebration_toast.value, state.completions >= 3);
        assert.equal(d.offline_downloads.value, state.paid);
      },
    };
    sdk.onFlags(() => {
      state.updates++;
      callbacks++;
    });
    return state;
  });
  for (const p of people) {
    await f.app.permission(p.subject, 0, "grant");
    await p.sdk.connect();
    p.check(await p.sdk.flags());
  }
  const setupDrainMs = await f.settle();
  const report = hour ? reportObserver(f) : undefined;
  const snapshots: unknown[][] = [];
  const before = f.db.writes;
  let nextCommit = f.now() + roll;
  const flushTimes: number[] = [];
  flagReads = callbacks = 0;
  const results = [];
  let sent = 0,
    nextRead = 0,
    matches = 0;
  for (const [rate, seconds] of stages) {
    const start = performance.now(),
      actions = rate * seconds;
    const dispatch: number[] = [],
      completions: number[] = [],
      decisions: number[] = [],
      reads: number[] = [];
    const initialReads = flagReads,
      initialRetries = retries,
      initialMatches = matches;
    for (let i = 0; i < actions; i += 20) {
      const scheduled = start + (i * 1000) / rate;
      const remaining = scheduled - performance.now();
      if (paced && remaining >= 1) await Bun.sleep(Math.floor(remaining));
      const tick = performance.now();
      const due = paced ? scheduled : tick;
      dispatch.push(Math.max(0, tick - due));
      // A single SDK drains in order. Independent listeners can be in flight together.
      const pending = new Map<number, Promise<void>>();
      for (let offset = 0; offset < 20; offset++) {
        const index = sent + offset;
        const { listener, name, properties } = activity(
          index,
          listeners,
          matchingPercent,
        );
        const p = people[listener];
        const previous = pending.get(listener);
        const capture = async () => {
          if (previous) await previous;
          const lost = primary && index % 5000 === 64;
          const changed =
            name === "UpgradeModalInteracted" || name === "EpisodeCompleted";
          const count = p.updates;
          if (lost) p.dropOnce();
          await p.sdk.capture(name, properties);
          if (lost) {
            assert.equal(p.sdk.size, 1);
            retries++;
            await p.sdk.flush();
          }
          assert.equal(p.sdk.size, 0);
          assert.equal(
            p.updates,
            count + Number(changed),
            "capture response must deliver exactly the expected flag update",
          );
          logical++;
          if (name === "UpgradeModalInteracted") p.interested = true;
          if (name === "EpisodeCompleted") p.completions++;
          if (changed) {
            matches++;
            assert.equal(
              p.sdk.flag("post_episode_experience", ""),
              p.interested ? "tailored-upgrade" : "standard-share",
            );
            assert.equal(
              p.sdk.flag("streak_celebration_toast", false),
              p.completions >= 3,
            );
            assert.equal(p.sdk.flag("offline_downloads", false), p.paid);
            decisions.push(performance.now() - due);
          }
          completions.push(performance.now() - due);
        };
        pending.set(listener, capture());
      }
      sent += 20;
      const refresh = [];
      const targetReads = hour
        ? Math.floor((sent * 39) / 24)
        : primary
          ? Math.floor((sent * 5) / 3)
          : 0;
      while (nextRead < targetReads) {
        const id = (nextRead++ * 17) % listeners;
        const p = people[id],
          same = pending.get(id);
        refresh.push(
          (async () => {
            if (same) await same;
            p.check(await p.sdk.flags());
            reads.push(performance.now() - due);
          })(),
        );
      }
      await Promise.all([...pending.values(), ...refresh]);
      if (errors.length) throw Error(errors[0]);
      await f.advance(
        Math.floor(((i + 20) * 1000) / rate) - Math.floor((i * 1000) / rate),
      );
      // SQLite publishes due rows lazily on reads. Tick it so a single
      // coordinator scan does not flush minutes of telemetry on the driver
      // thread. This does not bypass the simulated sink delay.
      if (paced && f.now() >= nextCommit) {
        const flush = performance.now();
        await f.lake.head("events_v1");
        flushTimes.push(performance.now() - flush);
        nextCommit += 1000;
      }
      if (primary && sent % (hour ? 240 : 10000) === 0) {
        const person = people[activations++];
        const event = paid(person.subject, "invoice-" + activations, f.now());
        assert.equal((await f.app.capture(event)).realtimeUpdated, true);
        ledger.set(key(person.subject, event.name, event.uuid), 1);
        person.paid = true;
      }
      if (report && sent % (rate * 60) === 0) snapshots.push(await report());
      if (full && sent % 60000 === 0)
        console.log(
          `  ${sent.toLocaleString("en-US")} captures, ${flagReads.toLocaleString("en-US")} flag reads`,
        );
    }
    const elapsed = performance.now() - start;
    results.push({
      targetRate: rate,
      scheduledSeconds: seconds,
      actions,
      flagReads: flagReads - initialReads,
      matched: matches - initialMatches,
      retries: retries - initialRetries,
      elapsedSeconds: +(elapsed / 1000).toFixed(3),
      lateWaves: dispatch.filter((lag) => lag > 20_000 / rate).length,
      dispatchMs: stats(dispatch),
      captureMs: stats(completions),
      decisionMs: stats(decisions),
      readMs: stats(reads),
    });
  }
  assert.equal(logical, sent);
  assert.equal(matches, (logical * matchingPercent) / 100);
  assert.equal(flagReads, nextRead);
  assert.equal(callbacks, flagReads + matches);
  const drain = await f.settle();
  await f.advance(roll);
  const settledFunnel = await report?.();
  if (report) {
    assert.equal(snapshots.length, 60);
    assert.deepEqual(settledFunnel, [864, 864, 360]);
  }
  const writes = f.db.writes - before;
  if (!matchingPercent) assert.equal(writes, 0);
  const distinctIds = ledger.size;
  assert.equal(distinctIds, logical + activations);
  const eventRows = await reconcile(f, "events_v1", exportTo, ledger);
  const changeRows = await reconcile(f, "changes_v1", exportTo);
  assert.equal(eventRows.rows, distinctIds + retries);
  assert.equal(changeRows.rows, listeners + activations);
  const first = people.filter((p) => p.interested).length;
  const streaks = people.filter((p) => p.completions >= 3).length;
  const members = await f.inspect(
    "SELECT ref, count(*) n FROM audience_members GROUP BY ref",
  );
  const counts = Object.fromEntries(members.map((r) => [r.ref, r.n]));
  assert.equal(counts["upgrade_modal_interacted@1"] ?? 0, first);
  assert.equal(counts["paid_subscribers@1"] ?? 0, activations);
  assert.equal(counts["binge_listeners@1"] ?? 0, streaks);
  return {
    listeners,
    paced,
    matchingPercent,
    setupDrainMs,
    logical,
    flagReads,
    activations,
    matches,
    first,
    streaks,
    retries,
    distinctIds,
    eventRows,
    changeRows,
    writes,
    drain,
    asOf: f.now(),
    flushMs: stats(flushTimes),
    stages: results,
    snapshots,
    settledFunnel,
  };
}
