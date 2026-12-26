// Finds events that were stored more than once, so reports need not look.
//
// A client that retries sends its events again, and every report must count
// them once. Comparing all events with each other is most of what a report
// costs, and almost none of them repeat. So this lists the few that do, hour by
// hour, and then marks the time up to which the list is complete.
import { MAX_ROWS, type Query } from "./basin.ts";
import { scoped } from "./foldRun.ts";

const DAY = 86_400_000;
// Rows take up to about six minutes to become visible. Wait longer than that
// before calling a time complete.
const MARGIN = 15 * 60_000;
// Look again at the last day, for rows that became visible even later.
const OVERLAP = DAY;
// How much later than the first copy a retry can arrive. Reports assume the
// same. Like everything here it goes by arrival: an imported or delayed row
// can have been received long before.
const RETRY = 7 * DAY;
// What one run covers at most. It only matters after a long pause.
const STEP = 7 * DAY;

export interface Repeat {
  source: string;
  uuid: string;
}
export interface Found {
  through: number;
  repeats: Repeat[];
  // Whether the list is complete up to `through` once these rows are in it.
  complete: boolean;
  // Whether there is more to do right away.
  more: boolean;
}

export async function findRepeats(
  query: Query,
  { project, after, now }: { project: string; after?: number; now: number },
): Promise<Found | undefined> {
  const scope = scoped(project);
  let start = after;
  if (start === undefined) {
    const [first] = await query(
      `SELECT MIN(received_at_ms) AS at FROM waymark.events WHERE ${scope}`,
    );
    if (first?.at == null) return;
    start = Number(first.at) - 1;
  }
  const newest = now - MARGIN;
  const through = Math.min(newest, start + STEP);
  if (through <= start) return;
  const from = start - OVERLAP;
  const until = `__ingest_ts <= to_timestamp_millis(${through})`;
  const rows = await query(
    `WITH recent AS (
       SELECT DISTINCT source, uuid FROM waymark.events
       WHERE ${scope} AND __ingest_ts > to_timestamp_millis(${from}) AND ${until}
     )
     SELECT h.source, h.uuid FROM waymark.events h
     JOIN recent r ON r.source = h.source AND r.uuid = h.uuid
     WHERE h.${scope} AND h.${until} AND h.__ingest_ts > to_timestamp_millis(${from - RETRY})
       AND NOT EXISTS (
         SELECT 1 FROM waymark.repeats l
         WHERE l.${scope} AND l.kind = 'event'
           AND l.source = h.source AND l.uuid = h.uuid)
     GROUP BY h.source, h.uuid HAVING COUNT(*) > 1 LIMIT ${MAX_ROWS}`,
  );
  // The next run leaves out what this one lists, so it gets further.
  const complete = rows.length < MAX_ROWS;
  return {
    through,
    repeats: rows.map((row) => ({
      source: String(row.source),
      uuid: String(row.uuid),
    })),
    complete,
    more: !complete || through < newest,
  };
}

// How many of a batch's rows queries can see, however often each was delivered.
export async function listed(query: Query, project: string, batch: number) {
  const [row] = await query(
    `SELECT COUNT(*) AS n FROM (
       SELECT DISTINCT source, uuid FROM waymark.repeats
       WHERE ${scoped(project)} AND batch = ${batch}
     ) delivered`,
  );
  return Number(row?.n ?? 0);
}
