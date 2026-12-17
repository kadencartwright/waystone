// Shared by the identity fold tests: synthetic traffic and the Journal's own
// identity code to compare against.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import type { Capture, IdentityFact } from "@waystone/protocol/contract";
import type { FoldedRow, Identities } from "../src/fold.ts";
import {
  CapacityError,
  initIdentity,
  materialize,
  resolve,
  type Delivery,
} from "./fixtures/journal-identity.ts";

let seed = 1;
export const reseed = (value: number) => (seed = value);
export const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
const pick = <T>(list: T[]) => list[Math.floor(rnd() * list.length)];

// The Journal's identity tables, driven the way the Durable Object drives them.
export function store() {
  const db = new DatabaseSync(":memory:");
  const sql = {
    exec(query: string, ...bindings: unknown[]) {
      if (!bindings.length && query.includes(";")) {
        db.exec(query);
        return { toArray: () => [], one: () => undefined };
      }
      const rows = db.prepare(query).all(...(bindings as never[]));
      return { toArray: () => rows, one: () => rows[0] };
    },
  } as unknown as SqlStorage;
  initIdentity(sql);
  let version = 0;
  return {
    sql,
    apply(e: Capture) {
      const out: Delivery = { events: [], identities: [] };
      db.exec("BEGIN");
      try {
        materialize(sql, out, structuredClone(e), "p", 1, ++version, true);
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        if (!(error instanceof CapacityError)) throw error;
        return { rows: [], status: "profile_limit" };
      }
      return { rows: out.identities, status: out.events[0].identity_status };
    },
  };
}

export function capture(seq: number, partial: Partial<Capture>): Capture {
  return {
    uuid: "e" + String(seq).padStart(6, "0"),
    event: "$set",
    distinctId: "",
    timestamp: 1000 + seq,
    properties: {},
    set: {},
    setOnce: {},
    unset: [],
    identified: false,
    processProfile: true,
    ...partial,
  };
}

const keys = ["plan", "city", "name", "tier"];
function traits(): Partial<Capture> {
  const out: Partial<Capture> = { set: {}, setOnce: {}, unset: [] };
  if (rnd() < 0.5) out.set = { [pick(keys)]: Math.floor(rnd() * 9) };
  if (rnd() < 0.3)
    out.setOnce = { [pick(keys)]: "first-" + Math.floor(rnd() * 9) };
  if (rnd() < 0.15) out.unset = [pick(keys)];
  return out;
}
// Offline devices send old timestamps. The clocks exist for them.
const skew = (seq: number) =>
  1000 + seq - (rnd() < 0.2 ? Math.floor(rnd() * 50) : 0);

// Devices sign in and out, some share an anonymous ID, a few are aliased
// before sign-in so that chains form.
export function wellFormed(n: number): Capture[] {
  const out: Capture[] = [];
  let anon = 0;
  const devices = Array.from({ length: 30 }, () => ({
    a: "a" + anon++,
    user: "",
  }));
  const users = Array.from({ length: 20 }, (_, i) => "u" + i);
  for (let seq = 1; seq <= n; seq++) {
    const dev = pick(devices);
    const x = rnd();
    const timestamp = skew(seq);
    if (x < 0.35) {
      const user = pick(users);
      out.push(
        capture(seq, {
          event: "$identify",
          distinctId: user,
          anonymousId: dev.a,
          identified: true,
          timestamp,
          ...traits(),
        }),
      );
      dev.user = user;
    } else if (x < 0.5) {
      dev.user = "";
      if (rnd() < 0.7) dev.a = "a" + anon++;
    } else if (x < 0.6 && !dev.user) {
      const fresh = "a" + anon++;
      out.push(
        capture(seq, {
          event: "$create_alias",
          distinctId: fresh,
          alias: dev.a,
          timestamp,
        }),
      );
      dev.a = fresh;
    } else if (x < 0.65 && dev.user) {
      out.push(
        capture(seq, {
          event: "$create_alias",
          distinctId: dev.user,
          alias: "x" + anon++,
          identified: true,
          timestamp,
        }),
      );
    } else {
      const next = { ...traits(), timestamp };
      if (!Object.keys(next.set!).length) next.set = { seen: seq };
      out.push(
        capture(seq, {
          distinctId: dev.user || dev.a,
          identified: !!dev.user,
          ...next,
        }),
      );
    }
  }
  return out;
}

// Every field comes from one small pool, so every rule collides.
export function hostile(n: number): Capture[] {
  const pool = Array.from({ length: 10 }, (_, i) => "k" + i);
  const out: Capture[] = [];
  for (let seq = 1; seq <= n; seq++) {
    const kind = pick(["identify", "identify", "alias", "set"]);
    const distinctId = pick(pool);
    const other = pick(pool);
    const timestamp = skew(seq);
    if (kind === "alias") {
      if (other === distinctId) continue;
      out.push(
        capture(seq, {
          event: "$create_alias",
          distinctId,
          alias: other,
          identified: rnd() < 0.2,
          timestamp,
          ...traits(),
        }),
      );
    } else if (kind === "identify") {
      out.push(
        capture(seq, {
          event: "$identify",
          distinctId,
          identified: true,
          timestamp,
          ...(other === distinctId ? {} : { anonymousId: other }),
          ...traits(),
        }),
      );
    } else {
      out.push(
        capture(seq, {
          distinctId,
          identified: rnd() < 0.3,
          timestamp,
          set: { [pick(keys)]: seq },
        }),
      );
    }
  }
  return out;
}

// The Journal decided an event's link and its traits together. Capture splits
// them, but the fold accepts both in one fact, so it can be compared directly.
export const facts = (events: Capture[]) =>
  events.map((e, i): IdentityFact => {
    const source = e.anonymousId ?? e.alias ?? "";
    return {
      project_id: "p",
      fact_id: e.uuid,
      seq: 0,
      event: e.event,
      distinct_id: e.distinctId,
      source_id: source === e.distinctId ? "" : source,
      is_identified: e.identified,
      set_json: JSON.stringify(e.set),
      set_once_json: JSON.stringify(e.setOnce),
      unset_json: JSON.stringify(e.unset),
      occurred_at_ms: e.timestamp,
      received_at_ms: i,
    };
  });
const mapping = (rows: FoldedRow[]) =>
  rows
    .filter((row) => row.kind !== "decision")
    .map((row) => ({
      source_uuid: row.fact_id,
      kind: row.kind,
      distinct_id: row.distinct_id,
      person_id: row.person_id,
      is_identified: row.is_identified,
      occurred_at_ms: row.occurred_at_ms,
      ingest_version: row.version,
      properties_json: row.properties_json,
    }));
const ids = (events: Capture[]) =>
  new Set(
    events.flatMap((e) => [
      e.distinctId,
      e.anonymousId ?? e.alias ?? e.distinctId,
    ]),
  );

export function compare(
  events: Capture[],
  rows: FoldedRow[],
  state: Identities,
) {
  const journal = store();
  const expected: unknown[] = [];
  const statuses: string[] = [];
  for (const e of events) {
    const result = journal.apply(e);
    statuses.push(result.status);
    for (const row of result.rows) {
      const { project_id: _p, received_at_ms: _r, ...rest } = row;
      expected.push(rest);
    }
  }
  const sort = (list: any[]) =>
    [...list].sort(
      (a, b) =>
        a.ingest_version - b.ingest_version ||
        (a.distinct_id < b.distinct_id ? -1 : 1),
    );
  assert.deepEqual(
    sort(mapping(rows)),
    sort(
      expected.map((row: any) => ({
        source_uuid: row.source_uuid,
        kind: row.kind,
        distinct_id: row.distinct_id,
        person_id: row.person_id,
        is_identified: row.is_identified,
        occurred_at_ms: row.occurred_at_ms,
        ingest_version: row.ingest_version,
        properties_json: row.properties_json,
      })),
    ),
  );
  assert.deepEqual(
    rows.filter((row) => row.kind === "decision").map((row) => row.status),
    statuses,
  );
  for (const id of ids(events))
    assert.deepEqual(state.resolve(id), resolve(journal.sql, id));
}
