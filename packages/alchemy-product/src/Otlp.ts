import type { InputEvent } from "./Events.ts";

export type OtlpAttributeRule =
  | { readonly type: "string"; readonly minLength?: number; readonly maxLength?: number; readonly pattern?: RegExp; readonly optional?: boolean }
  | { readonly type: "hex"; readonly length: number; readonly nonZero?: boolean; readonly optional?: boolean }
  | { readonly type: "enum"; readonly values: readonly string[]; readonly optional?: boolean }
  | { readonly type: "int"; readonly min?: number; readonly max?: number; readonly maxDigits?: number; readonly optional?: boolean }
  | { readonly type: "boolean"; readonly optional?: boolean };

export type OtlpSpanRule = {
  /** Override the Waystone event name (defaults to `${eventPrefix}${spanName}`). */
  readonly event?: string;
  /** Allowlisted span attribute providing `InputEvent.subject` / `distinct_id`. */
  readonly subjectAttribute: string;
  /** Strict attribute allowlist. Unlisted attributes are dropped, never forwarded. */
  readonly attributes: Readonly<Record<string, OtlpAttributeRule>>;
  /** Include `traceId`, `spanId`, `start`, `end`, `durationMs`, and `error` (default: true). */
  readonly includeTiming?: boolean;
};

export type OtlpTracePolicy = {
  /** Permitted `resource.attributes["service.name"]` values. */
  readonly services: readonly string[];
  /** Permitted span names and their strict projection rules. */
  readonly spans: Readonly<Record<string, OtlpSpanRule>>;
  /** Optional prefix prepended to span names when `rule.event` is omitted. */
  readonly eventPrefix?: string;
  /** Maximum OTLP/HTTP JSON request body size in bytes (default: 262,144). */
  readonly maxBodyBytes?: number;
  /** Maximum spans accepted in one OTLP batch (default: 30). */
  readonly maxSpans?: number;
  /** Static properties merged onto every projected event (e.g. `{ scope: "live", source: "rollout" }`). */
  readonly staticProperties?: Readonly<Record<string, string | number | boolean>>;
};

export type OtlpProjectedEvent = InputEvent & {
  readonly source: "server";
  readonly properties: Record<string, string | number | boolean>;
};

export class OtlpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "OtlpError";
    this.status = status;
  }
}

const DEFAULT_MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_MAX_SPANS = 30;

function isHex(value: unknown, length: number, nonZero = true): value is string {
  return (
    typeof value === "string" &&
    value.length === length &&
    /^[a-f0-9]+$/i.test(value) &&
    (!nonZero || !/^0+$/.test(value))
  );
}

type OtlpKeyValue = {
  readonly key?: unknown;
  readonly value?: {
    readonly stringValue?: unknown;
    readonly intValue?: unknown;
    readonly boolValue?: unknown;
  };
};

function parseAttributes(list: unknown): Map<string, OtlpKeyValue["value"]> {
  const attrs = new Map<string, OtlpKeyValue["value"]>();
  if (list === undefined) return attrs;
  if (!Array.isArray(list)) throw new OtlpError(400, "Invalid OTLP attributes");
  for (const item of list) {
    if (!item || typeof item !== "object") throw new OtlpError(400, "Invalid OTLP attribute entry");
    const { key, value } = item as OtlpKeyValue;
    if (typeof key !== "string" || !key || !value || typeof value !== "object")
      throw new OtlpError(400, "Invalid OTLP attribute entry");
    if (attrs.has(key)) throw new OtlpError(400, "Duplicate OTLP attribute key");
    attrs.set(key, value);
  }
  return attrs;
}

function validateAttribute(
  raw: OtlpKeyValue["value"] | undefined,
  rule: OtlpAttributeRule,
): string | number | boolean | undefined {
  if (raw === undefined) {
    if (rule.optional) return undefined;
    throw new OtlpError(400, "Missing required OTLP span attribute");
  }
  switch (rule.type) {
    case "hex": {
      const value = raw.stringValue;
      if (!isHex(value, rule.length, rule.nonZero ?? true))
        throw new OtlpError(400, "Invalid hex OTLP span attribute");
      return value;
    }
    case "enum": {
      const value = raw.stringValue;
      if (typeof value !== "string" || !rule.values.includes(value))
        throw new OtlpError(400, "Invalid enum OTLP span attribute");
      return value;
    }
    case "string": {
      const value = raw.stringValue;
      if (typeof value !== "string") throw new OtlpError(400, "Invalid string OTLP span attribute");
      if (rule.minLength !== undefined && value.length < rule.minLength)
        throw new OtlpError(400, "OTLP span attribute too short");
      if (rule.maxLength !== undefined && value.length > rule.maxLength)
        throw new OtlpError(400, "OTLP span attribute too long");
      if (rule.pattern && !rule.pattern.test(value))
        throw new OtlpError(400, "OTLP span attribute failed pattern check");
      return value;
    }
    case "int": {
      const text =
        typeof raw.stringValue === "string"
          ? raw.stringValue
          : typeof raw.intValue === "string"
            ? raw.intValue
            : typeof raw.intValue === "number" && Number.isSafeInteger(raw.intValue)
              ? String(raw.intValue)
              : undefined;
      if (text === undefined || !/^-?\d+$/.test(text))
        throw new OtlpError(400, "Invalid integer OTLP span attribute");
      const digits = text.startsWith("-") ? text.slice(1) : text;
      if (rule.maxDigits !== undefined && digits.length > rule.maxDigits)
        throw new OtlpError(400, "Integer OTLP span attribute exceeds digit limit");
      if (digits.length > 1 && digits.startsWith("0"))
        throw new OtlpError(400, "Integer OTLP span attribute cannot have leading zeros");
      const n = Number(text);
      if (!Number.isSafeInteger(n)) throw new OtlpError(400, "Integer OTLP span attribute out of range");
      if (rule.min !== undefined && n < rule.min)
        throw new OtlpError(400, "Integer OTLP span attribute below minimum");
      if (rule.max !== undefined && n > rule.max)
        throw new OtlpError(400, "Integer OTLP span attribute above maximum");
      // Preserve stringValue when transmitted as a string so downstream string filters stay exact.
      return typeof raw.stringValue === "string" ? text : n;
    }
    case "boolean": {
      if (typeof raw.boolValue !== "boolean")
        throw new OtlpError(400, "Invalid boolean OTLP span attribute");
      return raw.boolValue;
    }
  }
}

/**
 * Decode an OTLP/HTTP JSON ExportTraceServiceRequest into strictly allowlisted Waystone events.
 * Arbitrary attributes, URLs, cookies, span events, exception messages, and resource metadata
 * are never forwarded.
 */
export function decodeOtlpTraces(
  payload: unknown,
  policy: OtlpTracePolicy,
): OtlpProjectedEvent[] {
  if (!payload || typeof payload !== "object")
    throw new OtlpError(400, "Invalid OTLP payload");
  const resourceSpans = (payload as { resourceSpans?: unknown }).resourceSpans;
  if (!Array.isArray(resourceSpans) || !resourceSpans.length)
    throw new OtlpError(400, "Invalid OTLP resourceSpans");
  const maxSpans = policy.maxSpans ?? DEFAULT_MAX_SPANS;
  const eventPrefix = policy.eventPrefix ?? "";
  const batch: OtlpProjectedEvent[] = [];

  for (const resourceSpan of resourceSpans) {
    if (!resourceSpan || typeof resourceSpan !== "object")
      throw new OtlpError(400, "Invalid OTLP resourceSpan");
    const resource = (resourceSpan as { resource?: { attributes?: unknown } }).resource;
    const resourceAttrs = parseAttributes(resource?.attributes);
    const serviceName = resourceAttrs.get("service.name")?.stringValue;
    if (typeof serviceName !== "string" || !policy.services.includes(serviceName))
      throw new OtlpError(400, "Unauthorized OTLP service.name");

    const scopeSpans = (resourceSpan as { scopeSpans?: unknown }).scopeSpans;
    if (!Array.isArray(scopeSpans)) throw new OtlpError(400, "Invalid OTLP scopeSpans");

    for (const scopeSpan of scopeSpans) {
      if (!scopeSpan || typeof scopeSpan !== "object")
        throw new OtlpError(400, "Invalid OTLP scopeSpan");
      const spans = (scopeSpan as { spans?: unknown }).spans;
      if (!Array.isArray(spans)) throw new OtlpError(400, "Invalid OTLP spans");

      for (const span of spans) {
        if (batch.length >= maxSpans) throw new OtlpError(400, "OTLP span batch limit exceeded");
        if (!span || typeof span !== "object") throw new OtlpError(400, "Invalid OTLP span");

        const {
          traceId,
          spanId,
          startTimeUnixNano: start,
          endTimeUnixNano: end,
          name,
          status: rawStatus,
          attributes: rawAttrs,
        } = span as Record<string, unknown>;

        const statusCode =
          rawStatus === undefined
            ? 0
            : rawStatus && typeof rawStatus === "object"
              ? ((rawStatus as { code?: unknown }).code ?? 0)
              : -1;

        if (
          !isHex(traceId, 32, true) ||
          !isHex(spanId, 16, true) ||
          typeof start !== "string" ||
          typeof end !== "string" ||
          !/^\d{16,20}$/.test(start) ||
          !/^\d{16,20}$/.test(end) ||
          BigInt(end) < BigInt(start) ||
          (statusCode !== 0 && statusCode !== 1 && statusCode !== 2) ||
          typeof name !== "string" ||
          !Object.hasOwn(policy.spans, name)
        )
          throw new OtlpError(400, "Invalid OTLP span");

        const rule = policy.spans[name]!;
        const spanAttrs = parseAttributes(rawAttrs);
        const projected: Record<string, string | number | boolean> = {};

        for (const [attrKey, attrRule] of Object.entries(rule.attributes)) {
          const validated = validateAttribute(spanAttrs.get(attrKey), attrRule);
          if (validated !== undefined) projected[attrKey] = validated;
        }

        const subject = projected[rule.subjectAttribute];
        if (typeof subject !== "string" || !subject)
          throw new OtlpError(400, "Missing OTLP subject attribute");

        const delivery = `otel:${traceId.toLowerCase()}:${spanId.toLowerCase()}`;
        const at = Number(BigInt(start) / 1_000_000n);
        const timing: Record<string, string | number | boolean> =
          rule.includeTiming === false
            ? {}
            : {
                traceId,
                spanId,
                start,
                end,
                durationMs: Number(BigInt(end) - BigInt(start)) / 1e6,
                error: statusCode === 2,
              };

        batch.push({
          source: "server",
          name: rule.event ?? eventPrefix + name,
          subject,
          uuid: delivery,
          at,
          properties: {
            ...(policy.staticProperties ?? {}),
            delivery,
            ...timing,
            ...projected,
          },
        });
      }
    }
  }

  if (!batch.length) throw new OtlpError(400, "Empty OTLP span batch");
  return batch;
}

/** Convert projected OTLP events into Waystone `/batch/` wire records. */
export function toWaystoneBatch(events: readonly OtlpProjectedEvent[]) {
  return events.map((e) => ({
    event: e.name,
    uuid: e.uuid,
    distinct_id: e.subject,
    timestamp: new Date(e.at).toISOString(),
    properties: e.properties,
  }));
}

async function readBoundedBytes(request: Request, maxBytes: number): Promise<Uint8Array> {
  const advertised = request.headers.get("content-length");
  if (advertised !== null) {
    const length = Number(advertised);
    if (!Number.isSafeInteger(length) || length < 0)
      throw new OtlpError(400, "Invalid content-length");
    if (length > maxBytes) throw new OtlpError(413, "OTLP payload too large");
  }
  const reader = request.body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new OtlpError(413, "OTLP payload too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export type OtlpHandlerOptions = {
  /** Exact URL pathname to accept (default: `"/v1/traces"`). */
  readonly path?: string;
  /** Optional auth/trust gate checked before reading the body. */
  readonly authorize?: (request: Request) => boolean | Promise<boolean>;
};

/**
 * Create a Fetch handler for an allowlisted OTLP/HTTP JSON trace receiver.
 * Intended for private service bindings or authenticated server callers.
 */
export function createOtlpTraceHandler(
  policy: OtlpTracePolicy,
  sink: (events: readonly OtlpProjectedEvent[]) => Promise<void>,
  options: OtlpHandlerOptions = {},
) {
  const expectedPath = options.path ?? "/v1/traces";
  const maxBodyBytes = policy.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;

  return async function handleOtlpTraces(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== expectedPath)
      return new Response(null, { status: 404 });
    if (request.method !== "POST") return new Response(null, { status: 405 });
    if (options.authorize && !(await options.authorize(request)))
      return Response.json({ message: "Unauthorized" }, { status: 401 });
    const contentType = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (contentType !== "application/json") return new Response(null, { status: 415 });

    let events: OtlpProjectedEvent[];
    try {
      const bytes = await readBoundedBytes(request, maxBodyBytes);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      const parsed: unknown = JSON.parse(text);
      events = decodeOtlpTraces(parsed, policy);
    } catch (error) {
      if (error instanceof OtlpError) {
        return error.status === 413
          ? new Response(null, { status: 413 })
          : Response.json({ message: "Invalid OTLP spans" }, { status: error.status });
      }
      return Response.json({ message: "Invalid OTLP spans" }, { status: 400 });
    }

    try {
      await sink(events);
      return Response.json({});
    } catch (error) {
      if (error instanceof OtlpError)
        return Response.json({ message: error.message }, { status: error.status });
      return Response.json({ message: "Waystone unavailable" }, { status: 503 });
    }
  };
}

const DEFAULT_ROLLOUT_STAGES = ["off", "employee", "team", "5%", "25%", "100%"] as const;

export type RolloutOtlpOptions = {
  readonly serviceName?: string;
  readonly stages?: readonly string[];
  readonly extraSpans?: Readonly<Record<string, OtlpSpanRule>>;
  readonly maxBodyBytes?: number;
  readonly maxSpans?: number;
};

/**
 * Standard rollout trace policy matching governed release gateway spans
 * (`exposure`, `request`, `invite_created`, `first_guest_joined`).
 */
export function rolloutOtlpPolicy(options: RolloutOtlpOptions = {}): OtlpTracePolicy {
  const stages = options.stages ?? DEFAULT_ROLLOUT_STAGES;
  const baseAttributes: Record<string, OtlpAttributeRule> = {
    revision: { type: "hex", length: 64 },
    visitor: { type: "hex", length: 32 },
    audience: { type: "enum", values: ["sample", "staff"] },
    variant: { type: "enum", values: ["control", "candidate"] },
    stage: { type: "enum", values: stages },
    generation: { type: "int", min: 1, maxDigits: 10 },
    version: { type: "int", min: 0, maxDigits: 10 },
  };
  const roomOptional: Record<string, OtlpAttributeRule> = {
    ...baseAttributes,
    room: { type: "hex", length: 32, optional: true },
  };
  const roomRequired: Record<string, OtlpAttributeRule> = {
    ...baseAttributes,
    room: { type: "hex", length: 32 },
  };

  return {
    services: [options.serviceName ?? "workshop-rollout"],
    eventPrefix: "rollout_",
    maxBodyBytes: options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
    maxSpans: options.maxSpans ?? DEFAULT_MAX_SPANS,
    staticProperties: { scope: "live", source: "rollout" },
    spans: {
      exposure: { subjectAttribute: "visitor", attributes: roomOptional },
      request: { subjectAttribute: "visitor", attributes: roomOptional },
      invite_created: { subjectAttribute: "visitor", attributes: roomRequired },
      first_guest_joined: { subjectAttribute: "visitor", attributes: roomRequired },
      ...(options.extraSpans ?? {}),
    },
  };
}
