import assert from "node:assert/strict";
import test from "node:test";
import type { IdentityFact } from "@waystone/protocol/contract";
import {
  fold,
  Identities,
  linkFact,
  MAX_LINKS,
  ordered,
  type FoldedRow,
} from "../src/fold.ts";
import {
  capture,
  compare,
  facts,
  hostile,
  reseed,
  rnd,
  wellFormed,
} from "./identity-streams.ts";

test("folding facts in one pass emits the rows the Journal emitted", () => {
  reseed(11);
  let conflicts = 0;
  for (let stream = 0; stream < 200; stream++) {
    const events = stream % 2 ? hostile(80) : wellFormed(300);
    const state = new Identities();
    const rows = fold(state, facts(events));
    compare(events, rows, state);
    conflicts += rows.filter((row) => row.status === "conflict").length;
  }
  assert.ok(conflicts > 1000, "the streams must exercise rejected links");
});

test("a run that knows only the rows already folded continues exactly", () => {
  reseed(23);
  for (let stream = 0; stream < 200; stream++) {
    const events = stream % 2 ? hostile(80) : wellFormed(300);
    const all = facts(events);
    const table: FoldedRow[] = [];
    for (let at = 0; at < all.length;) {
      const size = 1 + Math.floor(rnd() * 40);
      // Each run starts from the table alone, as a JSON round trip.
      const rows = fold(
        Identities.from(structuredClone(table)),
        all.slice(at, at + size),
      );
      // Running the same batch again from the same table changes nothing.
      if (stream % 3 === 0)
        assert.deepEqual(
          fold(
            Identities.from(structuredClone(table)),
            all.slice(at, at + size),
          ),
          rows,
        );
      table.push(...rows);
      at += size;
    }
    compare(events, table, Identities.from(table));
  }
});

test("a profile that would exceed its size limit refuses the whole fact", () => {
  const events = [
    capture(1, {
      event: "$identify",
      distinctId: "user",
      anonymousId: "device",
      identified: true,
      set: { plan: "pro" },
    }),
    capture(2, {
      event: "$identify",
      distinctId: "user",
      anonymousId: "second",
      identified: true,
      set: { blob: "x".repeat(130 * 1024) },
    }),
    capture(3, { distinctId: "second", set: { plan: "free" } }),
  ];
  const state = new Identities();
  const rows = fold(state, facts(events));
  compare(events, rows, state);
  assert.equal(
    rows.filter((row) => row.kind === "decision")[1].status,
    "profile_limit",
  );
  assert.equal(state.root("second"), "second");
});

test("a person stops accepting devices at the link limit", () => {
  const events = [
    capture(1, { event: "$identify", distinctId: "user", identified: true }),
  ];
  for (let i = 0; i <= MAX_LINKS; i++)
    events.push(
      capture(i + 2, {
        event: "$create_alias",
        distinctId: "user",
        alias: "device-" + i,
        identified: true,
      }),
    );
  const state = new Identities();
  const rows = fold(state, facts(events));
  compare(events, rows, state);
  assert.equal(state.members("user").length, MAX_LINKS);
  assert.equal(rows.at(-1)!.status, "link_limit");
});

test("a retried fact is applied once, in receive order", () => {
  const [late, early] = facts([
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
  const input: IdentityFact[] = [
    { ...late, received_at_ms: 20 },
    { ...early, received_at_ms: 10 },
    { ...early, received_at_ms: 30 },
  ];
  const state = new Identities();
  const rows = fold(state, ordered(input));
  assert.equal(rows.filter((row) => row.kind === "decision").length, 2);
  assert.equal(state.root("device"), "b");
});

test("facts from one request keep the order they had in it", () => {
  const [first, second] = facts([
    capture(9, { distinctId: "user", setOnce: { source: "email" } }),
    capture(1, { distinctId: "user", setOnce: { source: "ad" } }),
  ]).map((f, seq) => ({ ...f, seq, received_at_ms: 5 }));
  const state = new Identities();
  fold(state, ordered([second, first]));
  assert.deepEqual(state.resolve("user").properties, { source: "email" });
});

test("a fact about an erased ID is decided and changes nothing", () => {
  const state = new Identities();
  const rows = fold(
    state,
    facts([
      capture(1, { distinctId: "gone", set: { email: "x" } }),
      capture(2, {
        event: "$identify",
        distinctId: "user",
        anonymousId: "gone",
        identified: true,
      }),
      capture(3, { distinctId: "user", set: { plan: "pro" } }),
    ]),
    new Set(["gone"]),
  );
  assert.deepEqual(
    rows.map((row) => [row.kind, row.distinct_id, row.status]),
    [
      ["decision", "gone", "suppressed"],
      ["decision", "user", "suppressed"],
      ["profile", "user", ""],
      ["decision", "user", "updated"],
    ],
  );
  assert.equal(state.root("gone"), "gone");
});

test("only a sign-in or an alias becomes a link fact, without its traits", () => {
  const link = (partial: Parameters<typeof capture>[1]) =>
    linkFact(capture(1, partial), "p", 0, 1);
  assert.equal(link({ event: "Played", distinctId: "user" }), undefined);
  assert.equal(link({ distinctId: "user", set: { plan: "pro" } }), undefined);
  const identify = link({
    event: "$identify",
    distinctId: "user",
    anonymousId: "user",
    set: { plan: "pro" },
  })!;
  assert.equal(identify.source_id, "");
  assert.equal(identify.set_json, "{}");
});
