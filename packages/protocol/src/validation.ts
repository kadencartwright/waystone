// Shared by both Workers before any product event is persisted. Wire decoding
// (compression, request headers and retries) belongs to the receiving Worker.
import { Data } from "effect";
import type { CaptureRow } from "./index.ts";
type Fields = Record<string, unknown>;

export interface Capture {
  // Assigned at the Worker boundary alone. Never copy from event properties.
  provenance?:
    Pick<CaptureRow, "source" | "subject"> | { source: "signed"; subject: "" };
  uuid: string;
  event: string;
  distinctId: string;
  timestamp: number;
  properties: Record<string, unknown>;
  set: Record<string, unknown>;
  setOnce: Record<string, unknown>;
  unset: string[];
  anonymousId?: string;
  alias?: string;
  identified: boolean;
  processProfile: boolean;
}

export class DecodeError extends Data.TaggedError("DecodeError")<{
  status: number;
  message: string;
  details?: string;
}> {}

export function fail(message: string, status = 400, details?: string): never {
  throw new DecodeError({ status, message, details });
}

export function fields(value: unknown): Fields {
  if (typeof value !== "object" || !value || Array.isArray(value))
    fail("Expected a JSON object");
  return value as Fields;
}

export function flag(value: unknown, fallback: boolean) {
  if (value === undefined) return fallback;
  if (typeof value !== "boolean")
    fail("Expected a boolean option", 400, "invalid_options");
  return value;
}

export function text(value: unknown, limit: number, field: string): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.trim() !== value ||
    value.length > limit ||
    /[\u0000-\u001f\u007f]|[\ud800-\udfff]/u.test(value)
  ) {
    fail(`Invalid ${field}`);
  }
  return value;
}

function id(value: unknown) {
  const s = text(
    typeof value === "number" && Number.isSafeInteger(value)
      ? String(value)
      : value,
    400,
    "ID",
  );
  if (
    /^(?:undefined|null|nan|true|false|\[object object\]|anonymous|guest|distinct_id|-1)$/i.test(
      s,
    )
  ) {
    fail("Placeholder identity");
  }
  return s;
}

function sameId(...candidates: unknown[]) {
  const supplied = candidates.filter((v) => v !== undefined).map(id);
  if (new Set(supplied).size > 1) fail("Conflicting identity fields");
  return supplied[0] as string | undefined;
}

export const uuidFormat = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;

function eventId(value: unknown) {
  if (value === undefined) return crypto.randomUUID();
  const s = text(value, 128, "event ID");
  return uuidFormat.test(s) ? s.toLowerCase() : s;
}

function checkContextIds(row: Fields, props: Fields) {
  for (const name of ["session_id", "window_id", "device_id"]) {
    const property = "$" + name;
    const value = row[name] ?? props[property];
    if (value != null) props[property] = text(value, 400, name);
  }
}

function time(value: unknown) {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = Math.round(value < 1e11 ? value * 1000 : value);
    if (ms >= 0 && ms <= 253402300799999) return ms;
  }
  if (
    typeof value === "string" &&
    /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)$/i.test(
      value,
    )
  ) {
    const result = Date.parse(value);
    const day = value.slice(0, 10);
    if (
      Number.isFinite(result) &&
      result >= 0 &&
      new Date(day).toISOString().slice(0, 10) === day
    )
      return result;
  }
  fail("Invalid timestamp", 400, "invalid_event_timestamp");
}

function timestamp(
  event: Fields,
  props: Fields,
  options: Fields,
  now: number,
  sent: unknown,
  historical: boolean,
) {
  const ignore = flag(
    options.disable_skew_correction ??
      event.$ignore_sent_at ??
      props.$ignore_sent_at,
    false,
  );
  let result = now;
  if (event.timestamp !== undefined) {
    result = time(event.timestamp);
    const sentAt = event.sent_at ?? sent;
    if (!ignore && !historical && sentAt != null) result += now - time(sentAt);
  } else if (event.offset !== undefined) {
    if (typeof event.offset !== "number" || !Number.isFinite(event.offset))
      fail("Invalid offset");
    result -= Math.round(event.offset);
  }
  if (result < 0 || result > now + 23 * 3600000)
    fail("Timestamp outside supported range", 400, "invalid_event_timestamp");
  return result;
}

const secret =
  /^\$?(?:ip|initial_ip|ip[_-]?address|password|authorization|cookie|set-cookie|secret|token|(?:access|refresh|id|project)[_-]?token|api[_-]?key|x-api-key|x-project-key|x-forwarded-for|cf-connecting-ip)$/i;
const unsafe = new Set(["__proto__", "constructor", "prototype"]);

// Attribution properties can include the original sign-in redirect URL.
function cleanUrl(value: string) {
  if (!/^[a-z]+:\/\//i.test(value)) return value;
  let url;
  try {
    url = new URL(value);
  } catch {
    return "";
  }
  let changed = !!(url.hash || url.username || url.password);
  url.username = url.password = url.hash = "";
  for (const key of new Set(url.searchParams.keys())) {
    if (
      secret.test(key) ||
      /^(?:code|state|signature|session|session_id)$/i.test(key)
    ) {
      url.searchParams.delete(key);
      changed = true;
    }
  }
  return changed ? url.href : value;
}

// Only walk JSON.parse output. Avoid recursion on unbounded, attacker-controlled depth.
function redact(obj: Fields | unknown[], depth = 0) {
  if (depth > 32) fail("Properties are too deeply nested");
  for (const [k, v] of Object.entries(obj)) {
    if (unsafe.has(k) || secret.test(k)) delete (obj as Fields)[k];
    else if (typeof v === "object" && v) redact(v as Fields, depth + 1);
    else if (typeof v === "string" && /(?:^|[_$])(?:url|referrer)$/i.test(k))
      (obj as Fields)[k] = cleanUrl(v);
    else if (typeof v === "number" && !Number.isFinite(v))
      fail("Non-finite number");
  }
}

function eventProperties(value: unknown) {
  if (value === undefined) return {};
  const props = fields(value);
  redact(props);
  return props;
}

function unsets(value: unknown) {
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value])
    .map((k) => text(k, 400, "unset key"))
    .filter((k) => !unsafe.has(k) && !secret.test(k));
}

export function normalize(
  row: Fields,
  props: Fields,
  now: number,
  sent: unknown,
  historical: boolean,
): Capture {
  const event = text(row.event, 200, "event name");
  const options = fields(row.options ?? {});
  const distinctId = sameId(
    row.distinct_id,
    props.distinct_id,
    props.$distinct_id,
  );
  if (distinctId === undefined) fail("Missing distinct_id");
  const processProfile = flag(
    options.process_person_profile ??
      row.$process_person_profile ??
      props.$process_person_profile,
    true,
  );
  if (event === "$merge_dangerously") fail("Unsafe merge is unsupported");
  if (
    !processProfile &&
    ["$identify", "$create_alias", "$groupidentify"].includes(event)
  ) {
    fail("Identity operations require person processing");
  }

  const identify = event === "$identify";
  const anonymousId = identify
    ? sameId(
        row.$anon_distinct_id,
        row.anon_distinct_id,
        props.$anon_distinct_id,
        props.anon_distinct_id,
      )
    : undefined;
  const alias =
    event === "$create_alias"
      ? sameId(row.alias, row.$alias, props.alias, props.$alias)
      : undefined;
  if (event === "$create_alias" && (!alias || alias === distinctId))
    fail("Invalid alias");
  const isKnown = flag(row.$is_identified ?? props.$is_identified, false);
  const userId = props.$user_id;
  const identified =
    identify ||
    isKnown ||
    userId === distinctId ||
    (Number.isSafeInteger(userId) && String(userId) === distinctId);
  const uuid = eventId(row.uuid === undefined ? props.$insert_id : row.uuid);
  const occurredAt = timestamp(row, props, options, now, sent, historical);
  const set = { ...eventProperties(props.$set), ...eventProperties(row.$set) };
  const setOnce = {
    ...eventProperties(props.$set_once),
    ...eventProperties(row.$set_once),
  };
  const unset = [...new Set([...unsets(props.$unset), ...unsets(row.$unset)])];
  for (const name of ["$set", "$set_once", "$unset"]) delete props[name];
  checkContextIds(row, props);
  redact(props);
  return {
    uuid,
    event,
    distinctId,
    timestamp: occurredAt,
    properties: props,
    set: processProfile ? set : {},
    setOnce: processProfile ? setOnce : {},
    unset: processProfile ? unset : [],
    identified,
    processProfile,
    ...(anonymousId && anonymousId !== distinctId ? { anonymousId } : {}),
    ...(alias ? { alias } : {}),
  };
}

export const hmacHex = /^[a-f0-9]{64}$/;
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export function invalid(): never {
  throw new DecodeError({ status: 400, message: "Invalid internal payload" });
}

export function exact(
  row: unknown,
  keys: readonly string[],
): row is Record<string, unknown> {
  return (
    isObject(row) &&
    Object.keys(row).length === keys.length &&
    keys.every((k) => Object.hasOwn(row, k))
  );
}

const captureKeys = [
  "uuid",
  "event",
  "distinct_id",
  "timestamp",
  "properties",
  "source",
  "subject",
] as const satisfies readonly (keyof CaptureRow)[];

/** Normalizes in place, extracting redacted trait operations from properties. */
export function validateCaptureRow(row: unknown, now: number): Capture {
  if (
    !exact(row, captureKeys) ||
    typeof row.uuid !== "string" ||
    typeof row.distinct_id !== "string" ||
    typeof row.timestamp !== "number" ||
    !Number.isSafeInteger(row.timestamp) ||
    row.timestamp < 0 ||
    row.timestamp > now + 23 * 3600000 ||
    (row.source !== "server" && row.source !== "browser") ||
    typeof row.subject !== "string" ||
    !hmacHex.test(row.subject) ||
    !isObject(row.properties)
  )
    invalid();
  const props = row.properties;
  if (
    ["api_key", "token", "project_token"].some((k) => Object.hasOwn(props, k))
  )
    invalid();
  if (
    row.source === "browser" &&
    (["$identify", "$create_alias", "$groupidentify", "$set"].includes(
      String(row.event),
    ) ||
      [
        "$set",
        "$set_once",
        "$unset",
        "$anon_distinct_id",
        "anon_distinct_id",
        "$alias",
        "alias",
        "$user_id",
        "$is_identified",
      ].some((k) => Object.hasOwn(props, k)))
  )
    invalid();
  // Use the existing identity rules and redactor. Bridge timestamps are always
  // epoch milliseconds, even near 1970. Preserve the sender's opaque event ID.
  const event = normalize(
    { ...row, timestamp: new Date(row.timestamp).toISOString() },
    props,
    now,
    undefined,
    true,
  );
  event.uuid = row.uuid;
  event.provenance = { source: row.source, subject: row.subject };
  return event;
}
