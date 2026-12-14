import { Effect } from "effect";
import {
  DecodeError,
  fail,
  fields,
  text,
  flag,
  uuidFormat,
  normalize,
} from "../../../packages/protocol/validation.ts";
export { DecodeError } from "../../../packages/protocol/validation.ts";
import type { Capture } from "./contract.ts";

type Fields = Record<string, unknown>;
const maxBody = 1024 * 1024;
const maxEvent = 128 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

// Never publish parser or stream errors, which can quote sensitive input.
const malformed = (cause: unknown) =>
  cause instanceof DecodeError
    ? cause
    : new DecodeError({ status: 400, message: "Invalid capture payload" });

const oversized = () =>
  new DecodeError({ status: 413, message: "Request exceeds 1 MiB" });

// Acquire each input or decompressor reader for the lifetime of this read.
// Early rejection and fiber interruption both cancel pending upstream work.
export function read(
  stream: ReadableStream<Uint8Array>,
  {
    declaredLength = 0,
    onError = malformed,
  }: {
    declaredLength?: number;
    onError?: (cause: unknown) => DecodeError;
  } = {},
) {
  return Effect.acquireUseRelease(
    Effect.try({ try: () => stream.getReader(), catch: onError }),
    (reader) =>
      Effect.gen(function* () {
        if (declaredLength > maxBody) return yield* oversized();
        // Grow geometrically so tiny chunks cannot force an unbounded allocation.
        let bytes: Uint8Array = new Uint8Array();
        let size = 0;
        while (true) {
          const part = yield* Effect.tryPromise({
            try: () => reader.read(),
            catch: onError,
          });
          if (part.done) break;
          const chunk = part.value;
          const end = size + chunk.length;
          if (end > maxBody) return yield* oversized();
          if (size === 0) bytes = chunk;
          else {
            if (end > bytes.length) {
              const next = new Uint8Array(
                Math.min(maxBody, Math.max(end, size * 2)),
              );
              next.set(bytes);
              bytes = next;
            }
            bytes.set(chunk, size);
          }
          size = end;
        }
        if (!size)
          return yield* new DecodeError({
            status: 400,
            message: "Empty request",
          });
        return bytes.subarray(0, size);
      }),
    (reader, exit) => {
      const release = Effect.sync(() => reader.releaseLock());
      if (exit._tag === "Success") return release;
      // Cancellation of an already errored reader rejects with the original
      // stream failure. Preserve the primary error and always release the lock.
      return Effect.tryPromise(() => reader.cancel()).pipe(
        Effect.ignore,
        Effect.ensuring(release),
      );
    },
  );
}

function expand(bytes: Uint8Array, method: "gzip" | "deflate") {
  return Effect.try({
    try: () => {
      // Feed small chunks, so one write cannot inflate the entire compressed body.
      let offset = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (offset >= bytes.length) return controller.close();
          controller.enqueue(bytes.slice(offset, offset + 4096));
          offset += 4096;
        },
      });
      return stream.pipeThrough(new DecompressionStream(method));
    },
    catch: malformed,
  }).pipe(Effect.flatMap((stream) => read(stream)));
}

function parameters(params: URLSearchParams) {
  return ["api_key", "token", "project_token"].flatMap((k) => params.getAll(k));
}

function checkV1(row: Fields) {
  if (typeof row.event !== "string" || !row.event.trim())
    fail("Invalid event name", 400, "missing_event_name");
  if (encoder.encode(row.event).length > 200)
    fail("Event name too long", 400, "event_name_too_long");
  if (typeof row.distinct_id !== "string" || !row.distinct_id.trim())
    fail("Missing distinct_id", 400, "missing_distinct_id");
  if (encoder.encode(row.distinct_id).length > 200)
    fail("ID too long", 400, "distinct_id_too_large");
  if (typeof row.timestamp !== "string")
    fail("Missing timestamp", 400, "invalid_event_timestamp");
  if (
    row.options !== undefined &&
    (!row.options ||
      typeof row.options !== "object" ||
      Array.isArray(row.options))
  ) {
    fail("Invalid options", 400, "invalid_options");
  }
}

function parse(request: Request, wire: string, url: URL, now: number) {
  const v1 = /^\/i\/v1\/analytics\/events\/?$/.test(url.pathname);
  const keys = new Set<unknown>(parameters(url.searchParams));
  const authorization = request.headers.get("authorization");
  if (authorization !== null) {
    const bearer = /^Bearer ([^\s,]+)$/i.exec(authorization);
    if (!bearer) fail("Invalid authorization", 401);
    keys.add(bearer[1]);
  }
  for (const name of ["x-api-key", "x-project-key"]) {
    if (request.headers.has(name)) keys.add(request.headers.get(name));
  }

  let json = wire.trimStart();
  if (!/^[\[{]/.test(json)) {
    const form = new URLSearchParams(json);
    for (const key of parameters(form)) keys.add(key);
    if (form.has("data")) {
      if (form.getAll("data").length !== 1) fail("Ambiguous form");
      if (form.has("compression") && form.get("compression") !== "base64")
        fail("Unsupported form compression", 415);
      json = form.get("data")!.trimStart();
    }
    if (!/^[\[{]/.test(json)) {
      const binary = atob(json.replace(/ /g, "+"));
      json = decoder.decode(Uint8Array.from(binary, (c) => c.charCodeAt(0)));
    }
  }

  const data: unknown = JSON.parse(json);
  const envelope = Array.isArray(data) ? {} : fields(data);
  const items = Array.isArray(data)
    ? data
    : envelope.batch === undefined
      ? [data]
      : envelope.batch;
  if (!Array.isArray(items) || !items.length)
    fail("Expected at least one event");
  if (items.length > 250) fail("At most 250 events per request", 413);
  if (envelope.batch !== undefined && envelope.event !== undefined)
    fail("Ambiguous batch");
  const collect = (fields: Fields) => {
    for (const k of ["api_key", "token", "project_token"])
      if (fields[k] !== undefined) keys.add(fields[k]);
  };
  collect(envelope);
  // For signed traffic the raw body is authenticated, but SDK headers are not.
  const sent = request.headers.has("x-waymark-signature")
    ? envelope.sent_at
    : (request.headers.get("posthog-request-timestamp") ?? envelope.sent_at);
  const historical = flag(envelope.historical_migration, false);
  const events: Capture[] = [];
  const drops: Array<{ uuid: string; details: string }> = [];
  const counts = new Map<string, number>();
  for (const item of items) {
    const row = fields(item);
    // Credentials are request-wide. Check even duplicates and dropped rows.
    collect(row);
    if (
      row.properties &&
      typeof row.properties === "object" &&
      !Array.isArray(row.properties)
    )
      collect(row.properties as Fields);
    let uuid: string | undefined;
    if (v1) {
      if (typeof row.uuid !== "string" || !uuidFormat.test(row.uuid))
        fail("Invalid v1 event UUID");
      uuid = row.uuid.toLowerCase();
      const repeats = counts.get(uuid);
      if (repeats !== undefined) {
        counts.set(uuid, repeats + 1);
        continue;
      }
      counts.set(uuid, 0);
    }
    try {
      if (encoder.encode(JSON.stringify(row)).length > maxEvent)
        fail("Event exceeds 128 KiB", 413, "event_too_big");
      if (v1) checkV1(row);
      const props = row.properties === undefined ? {} : fields(row.properties);
      events.push(normalize(row, props, now, sent, historical));
    } catch (error) {
      if (!uuid) throw error;
      // JSON.stringify on a deeply nested event may throw before redact runs.
      if (error instanceof RangeError)
        drops.push({ uuid, details: "malformed_event_properties" });
      else if (error instanceof DecodeError)
        drops.push({
          uuid,
          details: error.details ?? "malformed_event_properties",
        });
      else throw error;
    }
  }
  if (!keys.size) fail("Missing project key", 401);
  if (keys.size !== 1) fail("Mixed project keys");
  const key = text([...keys][0], 512, "project key");
  const duplicateCounts = Object.fromEntries(
    [...counts].filter(([, n]) => n > 0),
  );
  return { key, events, drops, duplicateCounts };
}

export function decode(request: Request, now: number) {
  return Effect.gen(function* () {
    if (!request.body)
      return yield* new DecodeError({ status: 400, message: "Empty request" });
    const url = new URL(request.url);
    const encoding = (
      request.headers.get("content-encoding") ??
      url.searchParams.get("compression") ??
      ""
    ).toLowerCase();
    const rawBody = yield* read(request.body, {
      declaredLength: Number(request.headers.get("content-length")),
    });
    let bytes = rawBody;
    if (
      encoding === "gzip-js" ||
      encoding === "gzip" ||
      (!encoding && rawBody[0] === 31 && rawBody[1] === 139)
    ) {
      bytes = yield* expand(rawBody, "gzip");
    } else if (encoding === "deflate") {
      bytes = yield* expand(rawBody, "deflate");
    } else if (encoding && encoding !== "identity" && encoding !== "base64") {
      return yield* new DecodeError({
        message: "Unsupported compression",
        status: 415,
      });
    }
    const parsed = yield* Effect.try({
      try: () => parse(request, decoder.decode(bytes), url, now),
      catch: malformed,
    });
    return { ...parsed, rawBody };
  });
}
