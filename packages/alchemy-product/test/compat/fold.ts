// Identity rules, applied after capture instead of during it. The Worker
// appends sign-ins, aliases and changed traits as facts and decides nothing. A
// scheduled run folds the facts it has not decided yet and appends the result.
//
// State is whatever the folded rows say: nothing here survives between runs.
import type {
  Capture,
  IdentityFact,
  IdentityRow,
} from "@waystone/protocol/contract";
import type { Reported } from "@waystone/protocol/profile";
import { assign, oversized, properties, type Traits } from "@waystone/protocol/traits";

type Person = { identified: boolean; traits: Traits };

export const MAX_LINKS = 512;

export type Status =
  | "unchanged"
  | "updated"
  | "linked"
  | "conflict"
  | "link_limit"
  | "profile_limit"
  | "suppressed";

export type FoldedRow = IdentityRow & {
  kind: "profile" | "link" | "decision";
  status: Status | "";
};

export const factId = (e: Capture) =>
  (e.provenance?.source ?? "public") + ":" + e.uuid;

// A sign-in or an alias. Its traits are a separate fact, because they belong
// to the account that sent them whether or not the device may be linked.
export function linkFact(
  e: Capture,
  project: string,
  seq: number,
  now: number,
): IdentityFact | undefined {
  if (e.event !== "$identify" && e.event !== "$create_alias") return;
  const source = e.anonymousId ?? e.alias ?? "";
  return {
    project_id: project,
    fact_id: factId(e),
    seq,
    event: e.event,
    distinct_id: e.distinctId,
    source_id: source === e.distinctId ? "" : source,
    is_identified: e.identified,
    set_json: "{}",
    set_once_json: "{}",
    unset_json: "[]",
    occurred_at_ms: e.timestamp,
    received_at_ms: now,
  };
}

// Traits that differ from what the user's object had stored.
export function traitFact(
  change: Reported,
  distinctId: string,
  project: string,
  now: number,
): IdentityFact {
  return {
    project_id: project,
    fact_id: change.id + ":traits",
    seq: change.seq,
    event: "$set",
    distinct_id: distinctId,
    source_id: "",
    is_identified: change.identified,
    set_json: JSON.stringify(change.set),
    set_once_json: JSON.stringify(change.setOnce),
    unset_json: JSON.stringify(change.unset),
    occurred_at_ms: change.at,
    received_at_ms: now,
  };
}

// A retried request appends the same fact twice. Keep the first copy.
export function ordered(facts: Iterable<IdentityFact>): IdentityFact[] {
  const first = new Map<string, IdentityFact>();
  for (const f of facts) {
    const seen = first.get(f.fact_id);
    if (!seen || f.received_at_ms < seen.received_at_ms)
      first.set(f.fact_id, f);
  }
  return [...first.values()].sort(
    (a, b) =>
      a.received_at_ms - b.received_at_ms ||
      a.seq - b.seq ||
      (a.fact_id < b.fact_id ? -1 : a.fact_id > b.fact_id ? 1 : 0),
  );
}

export class Identities {
  readonly links = new Map<string, string>();
  readonly people = new Map<string, Person>();
  readonly #members = new Map<string, Set<string>>();
  // The highest version among the rows this state was built from.
  version = 0;

  // The newest profile or link row for an ID is its whole state.
  static from(rows: Iterable<FoldedRow>): Identities {
    const latest = new Map<string, FoldedRow>();
    const state = new Identities();
    for (const row of rows) {
      if (row.version > state.version) state.version = row.version;
      if (row.kind === "decision") continue;
      const seen = latest.get(row.distinct_id);
      if (!seen || seen.version < row.version) latest.set(row.distinct_id, row);
    }
    for (const row of latest.values()) {
      if (row.kind === "link") state.#link(row.distinct_id, row.person_id);
      else
        state.people.set(row.distinct_id, {
          identified: row.is_identified,
          traits: new Map(JSON.parse(row.traits_json)),
        });
    }
    return state;
  }

  root(id: string): string {
    return this.links.get(id) ?? id;
  }

  members(person: string): string[] {
    return [...(this.#members.get(person) ?? [])].sort();
  }

  resolve(id: string) {
    const person = this.root(id);
    const profile = this.people.get(person);
    return {
      distinct_id: id,
      person_id: person,
      is_identified: profile?.identified ?? false,
      properties: properties(profile?.traits ?? new Map()),
    };
  }

  #link(member: string, person: string) {
    const old = this.links.get(member);
    if (old !== undefined) this.#members.get(old)?.delete(member);
    this.links.set(member, person);
    let set = this.#members.get(person);
    if (!set) this.#members.set(person, (set = new Set()));
    set.add(member);
  }

  // One fact either changes state completely or not at all.
  apply(f: IdentityFact, version: number, suppressed = false): FoldedRow[] {
    const person = this.root(f.distinct_id);
    const profile = this.people.get(person);
    const sourceId =
      f.source_id && f.source_id !== f.distinct_id ? f.source_id : "";
    let status: Status = "unchanged";
    let moved: string[] = [];
    let source: Person | undefined;
    // Repeating the same link is harmless. Never let a stale client join two
    // accounts, transfer someone else's alias, or promote a consumed device ID.
    if (suppressed) {
      status = "suppressed";
    } else if (f.event === "$identify" && person !== f.distinct_id) {
      status = "conflict";
    } else if (sourceId && this.root(sourceId) !== person) {
      source = this.people.get(sourceId);
      if (source?.identified || this.root(sourceId) !== sourceId) {
        status = "conflict";
      } else {
        const members = this.members(sourceId);
        if (members.length + this.members(person).length + 1 > MAX_LINKS)
          status = "link_limit";
        else moved = [sourceId, ...members];
      }
    }
    const rows: FoldedRow[] = [];
    const common = {
      project_id: f.project_id,
      fact_id: f.fact_id,
      occurred_at_ms: f.occurred_at_ms,
      received_at_ms: f.received_at_ms,
      version,
    };
    if (status === "unchanged") {
      const identified = profile?.identified ?? false;
      const promote = f.is_identified && !identified;
      const traits: Traits = new Map(profile?.traits);
      if (moved.length && source)
        for (const [key, cell] of source.traits) assign(traits, key, cell);
      const previous = JSON.stringify([...traits]);
      const clock = { at: f.occurred_at_ms, version };
      for (const [key, value] of Object.entries(JSON.parse(f.set_once_json)))
        assign(traits, key, { ...clock, op: "once", value });
      for (const [key, value] of Object.entries(JSON.parse(f.set_json)))
        assign(traits, key, { ...clock, op: "set", value });
      for (const key of JSON.parse(f.unset_json) as string[])
        assign(traits, key, { ...clock, op: "unset" });
      const json = JSON.stringify([...traits]);
      if (oversized(traits)) {
        // Each ID's own traits fit, but the merged person's do not. Nobody is
        // waiting for an answer, so refuse the fact whole and record it.
        status = "profile_limit";
        moved = [];
      } else if (promote || moved.length || json !== previous) {
        for (const id of moved) this.#link(id, person);
        if (moved.length) {
          this.people.delete(sourceId);
          this.#members.delete(sourceId);
        }
        const next = { identified: identified || f.is_identified, traits };
        this.people.set(person, next);
        const snapshot: FoldedRow = {
          ...common,
          kind: "profile",
          distinct_id: person,
          person_id: person,
          is_identified: next.identified,
          properties_json: JSON.stringify(properties(traits)),
          traits_json: json,
          status: "",
        };
        rows.push(snapshot);
        for (const id of moved)
          rows.push({
            ...snapshot,
            distinct_id: id,
            kind: "link",
            properties_json: "{}",
            traits_json: "[]",
          });
        status = moved.length ? "linked" : "updated";
      }
    }
    rows.push({
      ...common,
      kind: "decision",
      distinct_id: f.distinct_id,
      person_id: person,
      is_identified: this.people.get(person)?.identified ?? false,
      properties_json: "{}",
      traits_json: "[]",
      status,
    });
    return rows;
  }
}

// Facts must already be in the order they are to be applied. A fact about an
// erased ID is decided without touching anyone's state.
export function fold(
  state: Identities,
  facts: IdentityFact[],
  erased: ReadonlySet<string> = new Set(),
): FoldedRow[] {
  const rows: FoldedRow[] = [];
  for (const f of facts)
    rows.push(
      ...state.apply(
        f,
        ++state.version,
        erased.has(f.distinct_id) || erased.has(f.source_id),
      ),
    );
  return rows;
}
