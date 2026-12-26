// One run of the identity fold against the tables in Iceberg.
//
// It reads the facts nobody has decided yet, loads the folded state of just
// the IDs those facts touch, applies the rules and returns the rows to append.
// The caller sends them and must not start another run until they are
// visible: a run that cannot see the previous run's output may contradict it.
import { environment } from "@waystone/protocol/bridges";
import type { IdentityFact } from "@waystone/protocol/contract";
import { MAX_ROWS, type Query } from "./basin.ts";
import { fold, Identities, ordered, type FoldedRow } from "./fold.ts";

type Row = Record<string, unknown>;

export interface RunOptions {
  project: string;
  now: number;
  // Facts per run. Each one can touch two people and all of their devices.
  limit?: number;
  // A fact that lands in Iceberg later than this after it was received is
  // never folded. It bounds what every run has to scan.
  lookbackMs?: number;
  // The last version written, when the caller remembers it.
  version?: number;
  erased?: ReadonlySet<string>;
}

const DAY = 86_400_000;
export const quote = (value: string) => "'" + value.replaceAll("'", "''") + "'";

export function scoped(project: string) {
  if (!environment.test(project)) throw Error("Invalid Iceberg project");
  return `project_id = ${quote(project)}`;
}

const bool = (value: unknown) => value === true || Number(value) === 1;

function folded(row: Row, project: string): FoldedRow {
  return {
    project_id: project,
    fact_id: "",
    distinct_id: String(row.distinct_id),
    person_id: String(row.person_id),
    is_identified: bool(row.is_identified),
    occurred_at_ms: 0,
    received_at_ms: 0,
    version: Number(row.version),
    kind: row.kind as FoldedRow["kind"],
    properties_json: "{}",
    traits_json: String(row.traits_json),
    status: "",
  };
}

function raw(row: Row): IdentityFact {
  return {
    project_id: String(row.project_id),
    fact_id: String(row.fact_id),
    seq: Number(row.seq),
    event: String(row.event),
    distinct_id: String(row.distinct_id),
    source_id: String(row.source_id),
    is_identified: bool(row.is_identified),
    set_json: String(row.set_json),
    set_once_json: String(row.set_once_json),
    unset_json: String(row.unset_json),
    occurred_at_ms: Number(row.occurred_at_ms),
    received_at_ms: Number(row.received_at_ms),
  };
}

export async function foldRun(query: Query, options: RunOptions) {
  const scope = scoped(options.project);
  const since = options.now - (options.lookbackMs ?? 7 * DAY);
  // A decision row copies its fact's receive time, so one bound prunes both.
  const undecided = `f.${scope} AND f.received_at_ms >= ${since}
    AND NOT EXISTS (
      SELECT 1 FROM waymark.identities d
      WHERE d.${scope} AND d.kind = 'decision'
        AND d.received_at_ms >= ${since} AND d.fact_id = f.fact_id)`;

  let limit = Math.min(options.limit ?? 1000, MAX_ROWS);
  const read = await query(
    `SELECT f.* FROM waymark.identity_facts f WHERE ${undecided}
     ORDER BY f.received_at_ms, f.seq, f.fact_id LIMIT ${limit}`,
  );
  const more = read.length === limit;
  let facts = ordered(read.map(raw));
  if (!facts.length)
    return { facts, rows: [] as FoldedRow[], from: 0, to: 0, more };

  // Join inside the query instead of listing IDs. Links are one hop deep, so
  // two steps reach everyone a fact can affect: the people behind the IDs it
  // names, then all of their devices. A device that has since moved elsewhere
  // still has an old row naming this person, so rank each candidate's rows.
  let state: Row[];
  for (;;) {
    state = await query(
      `WITH pending AS (
         SELECT f.distinct_id, f.source_id FROM waymark.identity_facts f
         WHERE ${undecided} AND f.received_at_ms <= ${facts.at(-1)!.received_at_ms}
       ), touched AS (
         SELECT distinct_id FROM pending
         UNION SELECT source_id AS distinct_id FROM pending WHERE source_id <> ''
       ), mapping AS (
         SELECT distinct_id, person_id, kind, is_identified, version, traits_json
         FROM waymark.identities WHERE ${scope} AND kind <> 'decision'
       ), people AS (
         SELECT distinct_id FROM touched
         UNION SELECT m.person_id AS distinct_id
         FROM mapping m JOIN touched t ON t.distinct_id = m.distinct_id
       ), wanted AS (
         SELECT distinct_id FROM people
         UNION SELECT m.distinct_id
         FROM mapping m JOIN people p ON p.distinct_id = m.person_id
       )
       SELECT distinct_id, person_id, kind, is_identified, version, traits_json
       FROM (
         SELECT m.*, ROW_NUMBER() OVER (
           PARTITION BY m.distinct_id ORDER BY m.version DESC) AS newest
         FROM mapping m JOIN wanted w ON w.distinct_id = m.distinct_id
       ) ranked WHERE newest = 1 LIMIT ${MAX_ROWS}`,
    );
    if (state.length < MAX_ROWS) break;
    // A partial answer would fold against missing people. Take fewer facts.
    if (facts.length === 1) throw Error("Identity state exceeds one query");
    limit = Math.ceil(facts.length / 2);
    facts = facts.slice(0, limit);
  }

  let version = options.version;
  if (version === undefined) {
    const [top] = await query(
      `SELECT MAX(version) AS version FROM waymark.identities WHERE ${scope}`,
    );
    version = Number(top?.version ?? 0);
  }
  const identities = Identities.from(
    state.map((row) => folded(row, options.project)),
  );
  identities.version = version;
  const rows = fold(identities, facts, options.erased);
  return {
    facts,
    rows,
    from: version,
    to: identities.version,
    more: more || facts.length < read.length,
  };
}

// How many of a run's rows queries can see. Versions are never reused, so a
// version, kind and ID name one row however often it was delivered.
export async function visible(
  query: Query,
  project: string,
  run: { from: number; to: number },
) {
  const [row] = await query(
    `SELECT COUNT(*) AS n FROM (
       SELECT DISTINCT version, kind, distinct_id FROM waymark.identities
       WHERE ${scoped(project)} AND version > ${run.from} AND version <= ${run.to}
     ) delivered`,
  );
  return Number(row?.n ?? 0);
}

export async function linksVisible(
  query: Query,
  project: string,
  run: { from: number; to: number },
) {
  const [row] = await query(
    `SELECT COUNT(*) AS n FROM (
       SELECT DISTINCT version, distinct_id FROM waymark.links
       WHERE ${scoped(project)} AND version > ${run.from} AND version <= ${run.to}
     ) delivered`,
  );
  return Number(row?.n ?? 0);
}

// Everyone an account's erasure covers: the devices folded into it, and the
// devices it claimed since the last run, unless someone else owns them.
export async function members(query: Query, project: string, id: string) {
  const scope = scoped(project);
  const rows = await query(
    `WITH named AS (
       SELECT ${quote(id)} AS distinct_id
       UNION SELECT distinct_id FROM waymark.identities
       WHERE ${scope} AND kind = 'link' AND person_id = ${quote(id)}
       UNION SELECT source_id AS distinct_id FROM waymark.identity_facts
       WHERE ${scope} AND distinct_id = ${quote(id)} AND source_id <> ''
     )
     SELECT n.distinct_id, r.person_id, r.kind, r.is_identified FROM named n
     LEFT JOIN (
       SELECT i.distinct_id, i.person_id, i.kind, i.is_identified, ROW_NUMBER() OVER (
         PARTITION BY i.distinct_id ORDER BY i.version DESC) AS newest
       FROM waymark.identities i JOIN named c ON c.distinct_id = i.distinct_id
       WHERE i.${scope} AND i.kind <> 'decision'
     ) r ON r.distinct_id = n.distinct_id AND r.newest = 1
     ORDER BY n.distinct_id LIMIT ${MAX_ROWS}`,
  );
  const own = rows.find((row) => row.distinct_id === id);
  return {
    // Someone else's device or alias, not an account.
    linkedTo: own?.kind === "link" ? String(own.person_id) : undefined,
    ids: [
      id,
      ...rows
        .filter(
          (row) =>
            row.distinct_id !== id &&
            (row.person_id === id ||
              (row.kind !== "link" && !bool(row.is_identified))),
        )
        .map((row) => String(row.distinct_id)),
    ],
  };
}

export async function resolve(query: Query, project: string, id: string) {
  const scope = scoped(project);
  const newest = (sql: string) =>
    `SELECT person_id, is_identified, properties_json FROM waymark.identities
     WHERE ${scope} AND kind <> 'decision' AND distinct_id = ${sql}
     ORDER BY version DESC LIMIT 1`;
  const [row] = await query(newest(quote(id)));
  const person = String(row?.person_id ?? id);
  const [profile] = person === id ? [row] : await query(newest(quote(person)));
  return {
    distinct_id: id,
    person_id: person,
    is_identified: bool(profile?.is_identified),
    properties: JSON.parse(String(profile?.properties_json ?? "{}")),
  };
}
