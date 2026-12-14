import type { Capture, Delivery, IdentityRow } from "@waystone/protocol/contract";

// Per-key clocks prevent an offline device from overwriting a newer trait.
// Null is a legitimate value. Unsets need an explicit tombstone.
type Cell = {
  at: number;
  version: number;
  op: "set" | "once" | "unset";
  value?: unknown;
};
type Traits = Map<string, Cell>;
type Person = { id: string; identified: boolean; traits: Traits };
type Profile = { identified: number; traits: string };
const MAX_LINKS = 512;
const MAX_PROFILE_BYTES = 128 * 1024;
const text = new TextEncoder();

export class CapacityError extends Error {}

// "Once" means first accepted, even if an older client event arrives later.
// During a merge, two independent profiles may both have initialized the key.
// Their project-wide versions still tell us which was accepted first.
function assign(traits: Traits, key: string, cell: Cell) {
  const prev = traits.get(key);
  if (prev) {
    if (cell.op === "once" && prev.op !== "unset") {
      if (prev.op !== "once" || cell.version >= prev.version) return;
    } else if (
      cell.at < prev.at ||
      (cell.at === prev.at && cell.version < prev.version)
    ) {
      return;
    }
  }
  traits.set(key, cell);
}

function properties(person: Person) {
  return Object.fromEntries(
    [...person.traits]
      .filter(([, cell]) => cell.op !== "unset")
      .map(([key, cell]) => [key, cell.value]),
  );
}

function read(sql: SqlStorage, id: string, includeTraits = true): Person {
  const root =
    sql
      .exec<{ person: string }>("SELECT person FROM links WHERE member=?", id)
      .toArray()[0]?.person ?? id;
  if (!includeTraits) {
    const row = sql
      .exec<{ identified: number }>(
        "SELECT identified FROM people WHERE id=?",
        root,
      )
      .toArray()[0];
    // If a first identified event promotes an existing anonymous profile,
    // preserve its traits. A regular read does not need to decode them.
    if (!row || row.identified)
      return { id: root, identified: !!row, traits: new Map() };
  }
  const row = sql
    .exec<Profile>("SELECT identified, traits FROM people WHERE id=?", root)
    .toArray()[0];
  return {
    id: root,
    identified: !!row?.identified,
    traits: new Map(row && JSON.parse(row.traits)),
  };
}

export function resolve(sql: SqlStorage, id: string) {
  const p = read(sql, id);
  return {
    distinct_id: id,
    person_id: p.id,
    is_identified: p.identified,
    properties: properties(p),
  };
}

export function initIdentity(sql: SqlStorage) {
  sql.exec(`CREATE TABLE IF NOT EXISTS people(
      id TEXT PRIMARY KEY, identified INTEGER NOT NULL, traits TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS links(
      member TEXT PRIMARY KEY, person TEXT NOT NULL
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS links_by_person ON links(person)`);
}

export function explicitMutation(e: Capture): boolean {
  return (
    e.event === "$identify" ||
    e.event === "$create_alias" ||
    e.unset.length > 0 ||
    Object.keys(e.set).length > 0 ||
    Object.keys(e.setOnce).length > 0
  );
}

// Always called within the same synchronous transaction as receipt + delivery.
// Keep links one hop deep. When a root moves every member gets a fresh row,
// so consumers never need recursive queries or event rewrites.
export function materialize(
  sql: SqlStorage,
  out: Delivery,
  e: Capture,
  project: string,
  now: number,
  version: number,
  trusted: boolean,
) {
  const mutate = explicitMutation(e);
  const person = read(sql, e.distinctId, mutate);
  let status = "unchanged";
  const common = {
    project_id: project,
    occurred_at_ms: e.timestamp,
    received_at_ms: now,
    ingest_version: version,
  };
  if (e.processProfile && trusted) {
    const sourceId = e.anonymousId ?? e.alias;
    const source =
      sourceId && sourceId !== e.distinctId ? read(sql, sourceId) : undefined;
    const promote = e.identified && !person.identified;
    const moved: string[] = [];
    // Repeating the same link is harmless. Never let a stale client join two
    // accounts, transfer someone else's alias, or promote a consumed device ID.
    if (e.event === "$identify" && person.id !== e.distinctId) {
      status = "conflict";
    } else if (source && source.id !== person.id) {
      if (source.identified || source.id !== sourceId) {
        status = "conflict";
      } else {
        const members = sql
          .exec<{ member: string }>(
            "SELECT member FROM links WHERE person=?",
            source.id,
          )
          .toArray();
        const existing = sql
          .exec<{ n: number }>(
            "SELECT count(*) AS n FROM links WHERE person=?",
            person.id,
          )
          .one().n;
        if (members.length + existing + 1 > MAX_LINKS) {
          status = "link_limit";
        } else {
          moved.push(source.id, ...members.map((m) => m.member));
          for (const id of moved) {
            sql.exec(
              "INSERT INTO links(member,person) VALUES (?,?) ON CONFLICT(member) DO UPDATE SET person=excluded.person",
              id,
              person.id,
            );
          }
          sql.exec("DELETE FROM people WHERE id=?", source.id);
          for (const [key, cell] of source.traits)
            assign(person.traits, key, cell);
          status = "linked";
        }
      }
    }
    if (
      status !== "conflict" &&
      status !== "link_limit" &&
      (promote || moved.length || mutate)
    ) {
      const previous = JSON.stringify([...person.traits]);
      person.identified ||= e.identified;
      const clock = { at: e.timestamp, version };
      for (const [key, value] of Object.entries(e.setOnce))
        assign(person.traits, key, { ...clock, op: "once", value });
      for (const [key, value] of Object.entries(e.set))
        assign(person.traits, key, { ...clock, op: "set", value });
      for (const key of e.unset)
        assign(person.traits, key, { ...clock, op: "unset" });
      const traits = JSON.stringify([...person.traits]);
      if (text.encode(traits).length > MAX_PROFILE_BYTES)
        throw new CapacityError("Person profile exceeds 128 KiB");
      if (promote || moved.length || traits !== previous) {
        sql.exec(
          "INSERT INTO people(id,identified,traits) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET identified=excluded.identified, traits=excluded.traits",
          person.id,
          Number(person.identified),
          traits,
        );
        const snapshot: IdentityRow = {
          ...common,
          source_uuid: e.uuid,
          kind: "profile",
          distinct_id: person.id,
          person_id: person.id,
          is_identified: person.identified,
          properties_json: JSON.stringify(properties(person)),
        };
        out.identities.push(snapshot);
        for (const id of moved)
          out.identities.push({
            ...snapshot,
            distinct_id: id,
            kind: "link",
            properties_json: "{}",
          });
        if (!moved.length) status = "updated";
      }
    }
  }
  const prop = (name: string) =>
    typeof e.properties[name] === "string"
      ? (e.properties[name] as string)
      : "";
  // Do not publish a rejected link as a usable identity property. Preserve
  // the event and its explicit diagnostic status for conflict investigation.
  if (status === "conflict" || status === "link_limit") {
    for (const key of [
      "$anon_distinct_id",
      "anon_distinct_id",
      "$alias",
      "alias",
    ])
      delete e.properties[key];
  }
  out.events.push({
    ...common,
    source: e.provenance?.source ?? "public",
    subject: e.provenance?.subject ?? "",
    uuid: e.uuid,
    event: e.event,
    distinct_id: e.distinctId,
    person_id: person.id,
    is_identified: person.identified,
    session_id: prop("$session_id"),
    device_id: prop("$device_id"),
    properties_json: JSON.stringify(e.properties),
    identity_status: status,
  });
  return status === "conflict" || status === "link_limit";
}
