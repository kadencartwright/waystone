import type { BasinViewSchema } from "@alchemy.run/ontology/BasinView";
import * as S from "effect/Schema";

const scope = { project_id: S.NonEmptyString, tenant_id: S.NonEmptyString };
export const EventRow = S.Struct({
  ...scope,
  source: S.NonEmptyString,
  subject: S.NonEmptyString,
  uuid: S.NonEmptyString,
  event: S.NonEmptyString,
  distinct_id: S.NonEmptyString,
  is_identified: S.Boolean,
  session_id: S.NullOr(S.String),
  device_id: S.NullOr(S.String),
  occurred_at_ms: S.Int,
  received_at_ms: S.Int,
  wire_rev: S.Int,
  payload_digest: S.String,
  properties_json: S.String,
});
export type EventRow = typeof EventRow.Type;
const text = S.NullOr(S.String);
export const ChangeRow = S.Struct({
  ...scope,
  kind: S.Literals(["link", "profile", "denial", "receipt", "repeat", "fact"]),
  logical_id: S.String,
  version: S.Int,
  seq: S.Int,
  at_ms: S.Int,
  distinct_id: text,
  person_id: text,
  is_identified: S.NullOr(S.Boolean),
  denial_reason: text,
  denied: S.NullOr(S.Boolean),
  repeat_source: text,
  repeat_uuid: text,
  metric: text,
  unit: text,
  value: S.NullOr(S.Number),
  payload_json: text,
});
export type ChangeRow = typeof ChangeRow.Type;
export const schemas = { events_v1: EventRow, changes_v1: ChangeRow };
export type Lane = keyof typeof schemas;
export type Scope = { project: string; tenant: string };
export const scopeKey = ({ project, tenant }: Scope) => JSON.stringify([project, tenant]);
export function change(
  scope: Scope,
  kind: ChangeRow["kind"],
  id: string,
  subject: string,
  version: number,
  at: number,
  details: Partial<Pick<ChangeRow, "person_id" | "payload_json" | "denied" | "denial_reason">> = {},
): ChangeRow {
  return {
    project_id: scope.project,
    tenant_id: scope.tenant,
    kind,
    logical_id: id,
    version,
    seq: version,
    at_ms: at,
    distinct_id: subject,
    person_id: null,
    is_identified: null,
    denial_reason: null,
    denied: null,
    repeat_source: null,
    repeat_uuid: null,
    metric: null,
    unit: null,
    value: null,
    payload_json: null,
    ...details,
  };
}

/** Shared by the production sink and its delivery checkpoint. */
export const rollingSeconds = 300;

const columns = [
  "uuid",
  "source",
  "subject",
  "event",
  "distinct_id",
  "is_identified",
  "session_id",
  "device_id",
  "occurred_at_ms",
  "received_at_ms",
  "properties_json",
  "person_id",
  "payload_digest",
] as const;
export const productBasinViewSchema = {
  columns,
  events: "events_v1",
  changes: "changes_v1",
  project: "project_id",
  tenant: "tenant_id",
  source: "source",
  id: "uuid",
  subject: "subject",
  distinct: "distinct_id",
  received: "received_at_ms",
  digest: "payload_digest",
  occurred: "occurred_at_ms",
  person: "person_id",
  version: "version",
  sequence: "seq",
  logicalId: "logical_id",
  kind: "kind",
  denied: "denied",
} as const satisfies BasinViewSchema;
