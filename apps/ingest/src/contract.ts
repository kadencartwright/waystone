import type { Fact } from "../../../packages/protocol/index.ts";

// One source of truth for the Worker payloads and Alchemy's Basin stream schemas.
export const eventFields = {
  project_id: "string",
  source: "string",
  subject: "string",
  uuid: "string",
  event: "string",
  distinct_id: "string",
  person_id: "string",
  is_identified: "bool",
  session_id: "string",
  device_id: "string",
  occurred_at_ms: "int64",
  received_at_ms: "int64",
  ingest_version: "int64",
  properties_json: "string",
  identity_status: "string",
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

export const identityFields = {
  project_id: "string",
  source_uuid: "string",
  distinct_id: "string",
  person_id: "string",
  is_identified: "bool",
  occurred_at_ms: "int64",
  received_at_ms: "int64",
  ingest_version: "int64",
  kind: "string",
  properties_json: "string",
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
export type IdentityRow = Row<typeof identityFields>;

export type { Capture } from "../../../packages/protocol/validation.ts";

export interface Delivery {
  events: EventRow[];
  identities: IdentityRow[];
}

// Basin accepts a send before schema validation. Validate at the transaction
// boundary so malformed rows cannot be acknowledged and later discarded.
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

export function validateDelivery(batch: Delivery) {
  check(eventFields, batch.events);
  check(identityFields, batch.identities);
}
