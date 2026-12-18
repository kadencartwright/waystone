import type { Fact } from "./index.ts";

// One source of truth for the Worker payloads and Alchemy's Basin stream schemas.
export const eventFields = {
  project_id: "string",
  source: "string",
  subject: "string",
  uuid: "string",
  event: "string",
  distinct_id: "string",
  is_identified: "bool",
  session_id: "string",
  device_id: "string",
  occurred_at_ms: "int64",
  received_at_ms: "int64",
  properties_json: "string",
} as const;

export const factFields = {
  project_id: "string",
  fact_id: "string",
  kind: "string",
  subject: "string",
  unit: "string",
  flag: "string",
  variant: "string",
  experiment: "string",
  metric: "string",
  event_uuid: "string",
  source: "string",
  design: "string",
  detail: "string",
  version: "int64",
  occurred_at_ms: "int64",
  value: "float64",
} as const satisfies Record<keyof Fact, "string" | "int64" | "float64">;

// What capture knows about identity: a sign-in, an alias, or traits that really
// changed. Nothing is decided here. The hourly fold reads these rows.
export const identityFactFields = {
  project_id: "string",
  // Source and event UUID, so a public event cannot claim a server's ID.
  fact_id: "string",
  // Position in the request. Facts from one request share a receive time.
  seq: "int64",
  event: "string",
  distinct_id: "string",
  // The anonymous ID of an identify or the alias of a create-alias. Empty otherwise.
  source_id: "string",
  is_identified: "bool",
  set_json: "string",
  set_once_json: "string",
  unset_json: "string",
  occurred_at_ms: "int64",
  received_at_ms: "int64",
} as const;

// What the fold decided. The newest "profile" or "link" row for an ID is its
// current state. Every fact also gets one "decision" row, which is how a later
// run knows the fact is done and how a rejected link can be found afterwards.
export const identityFields = {
  project_id: "string",
  fact_id: "string",
  distinct_id: "string",
  person_id: "string",
  is_identified: "bool",
  occurred_at_ms: "int64",
  received_at_ms: "int64",
  version: "int64",
  kind: "string",
  properties_json: "string",
  // Per-key clocks. Without them a later run could not tell which of two
  // writes to a trait is newer.
  traits_json: "string",
  status: "string",
} as const;

// Device-to-person links separated from profiles so trait updates never bloat
// the table reports join against events. The highest version per ID wins.
export const linkFields = {
  project_id: "string",
  distinct_id: "string",
  person_id: "string",
  is_identified: "bool",
  version: "int64",
} as const;

// Opted-out and erased IDs, in the clear so queries can join them. Each change
// is a row. The highest revision for an ID and reason is the current answer.
export const denialFields = {
  project_id: "string",
  distinct_id: "string",
  reason: "string",
  denied: "bool",
  revision: "int64",
  at_ms: "int64",
} as const;

// Events stored more than once. Reports compare only these with their copies.
// A "mark" says the list is complete for everything that arrived by then. It
// is written after queries can see the rows it vouches for.
export const repeatFields = {
  project_id: "string",
  kind: "string",
  source: "string",
  uuid: "string",
  through_ms: "int64",
  // Numbers the job's appends, so it can tell when one is visible.
  batch: "int64",
} as const;

type Row<T> = {
  -readonly [K in keyof T]: T[K] extends "int64" | "float64"
    ? number
    : T[K] extends "bool"
      ? boolean
      : string;
};

export type EventRow = Row<typeof eventFields>;
export type FactRow = Row<typeof factFields>;
export type IdentityFact = Row<typeof identityFactFields>;
export type IdentityRow = Row<typeof identityFields>;
export type LinkRow = Row<typeof linkFields>;
export type DenialRow = Row<typeof denialFields>;
export type RepeatRow = Row<typeof repeatFields>;

export type { Capture } from "./validation.ts";

// Basin accepts a send before schema validation. Validate before
// sending so malformed rows cannot be acknowledged and later discarded.
function check<T extends Record<string, string>>(fields: T, rows: Row<T>[]) {
  for (const row of rows) {
    for (const key in fields) {
      const v = row[key];
      const ok =
        fields[key] === "string"
          ? typeof v === "string"
          : fields[key] === "bool"
            ? typeof v === "boolean"
            : fields[key] === "float64"
              ? Number.isFinite(v)
              : Number.isSafeInteger(v);
      if (!ok) throw new Error("Invalid pipeline row");
    }
  }
}

export function validateFacts(rows: Fact[]) {
  check(factFields, rows);
}

export function validateCapture(events: EventRow[], facts: IdentityFact[]) {
  check(eventFields, events);
  check(identityFactFields, facts);
}
