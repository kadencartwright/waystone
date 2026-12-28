import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import { it } from "@alchemy.run/test";
import { Insight } from "@waystone/alchemy-product/Insights";
import { singleReferenceFunnel } from "../sim/funnel.ts";
import { funnel } from "../src/analytics/studio.ts";

it("matches the regular funnel at ordering, date and conversion boundaries", () => {
  const db = new Database(":memory:");
  const day = 86_400_000;
  const asOf = Date.UTC(2026, 11, 15, 12);
  const first = Date.UTC(2026, 11, 2);
  const [click, open, paid] = funnel.events;
  try {
    db.run("CREATE TABLE events (user_id TEXT, event TEXT, timestamp INTEGER)");
    const insert = db.prepare("INSERT INTO events VALUES (?,?,?)");
    const regular = db.query(
      Insight.compile({ ...funnel, asOf }, "sqlite").sql,
    );
    const trial = db.query(singleReferenceFunnel(asOf));
    const compare = (label: string) =>
      assert.deepEqual(trial.all(), regular.all(), label);
    compare("empty");
    const examples: [string, number[], number?][] = [
      ["all steps", [0, 1, 2]],
      ["click and open tied", [0, 0, 1]],
      ["open and activation tied", [0, 1, 1]],
      ["open before click", [1, 0, 2]],
      ["activation before open", [0, 2, 1]],
      ["exactly on the deadline", [0, 1, day]],
      ["past the deadline", [0, 1, day + 1]],
      ["open at deadline", [0, day, day + 1]],
      ["click outside the period", [-1, 0, 1]],
      ["activation at cutoff", [0, 1, 2], asOf - 2],
      ["activation after cutoff", [0, 1, 2], asOf - 1],
    ];
    for (const [label, timestamps, base = first] of examples) {
      db.run("DELETE FROM events");
      timestamps.forEach((offset, i) =>
        insert.run("listener", funnel.events[i], base + offset),
      );
      compare(label);
    }
    db.run("DELETE FROM events");
    // All length-five histories of the three relevant steps on several clocks.
    // These include repeated starts, out-of-order rows, ties and late payments.
    const labels = [click, open, paid];
    for (const times of [
      [0, 1, 2, 3, 4],
      [0, 0, 1, 2, 2],
      [0, 1, day, day + 1, day + 2],
      [day + 5, 0, 1, day + 6, day + 10],
    ]) {
      for (let code = 0; code < 3 ** 5; code++) {
        db.run("DELETE FROM events");
        for (let i = 0; i < times.length; i++)
          insert.run(
            String(code),
            labels[Math.floor(code / 3 ** i) % 3],
            first + times[i],
          );
        compare(`history ${code} on clock ${times}`);
      }
    }
    db.run("DELETE FROM events");
    for (const id of ["", null, "a", "b"])
      for (const [i, label] of labels.entries())
        insert.run(id, label, first + i);
    compare("two eligible and two missing identities");
  } finally {
    db.close();
  }
});
