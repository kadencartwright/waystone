import type { CaptureResult, ProductEvent } from "./capture.ts"
import type { Json } from "./types.ts"

export type { CaptureResult, ProductEvent }
export type RenderedFlag = NonNullable<ProductEvent["rendered"]>[number]
export type EventInput = Omit<ProductEvent, "uuid"> & { uuid?: string }
export type ServerEvent = EventInput & {
  /** Explicitly allow this context to be saved for rollout previews. */
  sample?: boolean
}

export type IdentityInput = {
  uuid?: string
  anonymousId?: string
  set?: Record<string, Json>
  setOnce?: Record<string, Json>
}

/** Whitelist wire fields. In particular, browser events cannot provide a context or opt into sampling. */
export function productEvent({
  uuid = crypto.randomUUID(),
  event,
  properties,
  timestamp,
  rendered,
}: EventInput): ProductEvent {
  return {
    uuid,
    event,
    properties,
    ...(timestamp === undefined ? {} : { timestamp }),
    rendered: rendered?.map(({ key, variant, version }) => ({ key, variant, version })),
  }
}

export function captureResult(value: unknown, uuid: string): CaptureResult {
  const result = value as CaptureResult
  const strings = (xs: unknown) => Array.isArray(xs) && xs.every((x) => typeof x === "string")
  if (
    result?.uuid !== uuid ||
    typeof result.duplicate !== "boolean" ||
    !strings(result.enrolled) ||
    !strings(result.credited) ||
    !strings(result.warnings)
  )
    throw new Error("Invalid capture receipt")
  return result
}

export type LegacyFlagMap = Readonly<Record<string, { true: string; false: string }>>

/** For event properties only. Legacy results never produce a versioned exposure. */
export function observeLegacyFlag(
  key: string,
  value: boolean | string | null | undefined,
  mapping: LegacyFlagMap,
  isDefaulted = false,
): Record<string, Json> {
  if (isDefaulted || value == null || value === "")
    return { key, source: "legacy", reason: "fallback", value: value ?? null }
  const variant =
    typeof value === "string"
      ? value
      : Object.hasOwn(mapping, key)
        ? mapping[key][value ? "true" : "false"]
        : undefined
  return variant
    ? { key, source: "legacy", reason: "observed", value, variant }
    : { key, source: "legacy", reason: "unmapped", value }
}
