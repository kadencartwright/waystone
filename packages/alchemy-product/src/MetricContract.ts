import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import * as S from "effect/Schema";

export const MetricRole = S.Literals(["exposure", "guardrail", "outcome"]);
export type MetricRole = typeof MetricRole.Type;

export const CountMetricUnit = S.Literals([
  "browsers",
  "people",
  "responses",
  "requests",
  "rooms",
  "events",
  "ms",
  "count",
]);
export type CountMetricUnit = typeof CountMetricUnit.Type;

export const MetricUnit = S.Union([CountMetricUnit, S.Literal("fraction")]);
export type MetricUnit = typeof MetricUnit.Type;

const MetricId = S.String.check(S.isPattern(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/));
const PositiveInt = S.Int.check(S.isGreaterThan(0));

export const CountMetricDefinition = S.Struct({
  role: MetricRole,
  unit: CountMetricUnit,
  description: S.NonEmptyString,
  thresholdMs: S.optionalKey(PositiveInt),
});
export type CountMetricDefinition = typeof CountMetricDefinition.Type;

export const RatioMetricDefinition = S.Struct({
  role: MetricRole,
  unit: S.Literal("fraction"),
  description: S.NonEmptyString,
  numerator: MetricId,
  denominator: MetricId,
});
export type RatioMetricDefinition = typeof RatioMetricDefinition.Type;

export const MetricDefinition = S.Union([CountMetricDefinition, RatioMetricDefinition]);
export type MetricDefinition = typeof MetricDefinition.Type;

export const MetricCatalogSchema = S.Record(MetricId, MetricDefinition);
export type MetricCatalog = Record<string, MetricDefinition>;

export const MeasurementPlanSchema = S.Struct({
  id: S.NonEmptyString,
  subject: S.NonEmptyString,
  policy: S.optionalKey(S.NonEmptyString),
  metrics: MetricCatalogSchema,
});
export type MeasurementPlan = typeof MeasurementPlanSchema.Type;

export function isRatioMetric(def: MetricDefinition): def is RatioMetricDefinition {
  return def.unit === "fraction";
}

function validateCatalogReferences(catalog: MetricCatalog): void {
  for (const [id, def] of Object.entries(catalog)) {
    if (!isRatioMetric(def)) continue;
    const num = catalog[def.numerator];
    const den = catalog[def.denominator];
    if (!num || isRatioMetric(num))
      throw new Error(`Ratio metric "${id}" numerator "${def.numerator}" must be a count metric in the catalog`);
    if (!den || isRatioMetric(den))
      throw new Error(`Ratio metric "${id}" denominator "${def.denominator}" must be a count metric in the catalog`);
  }
}

/** Strictly decode and validate a declarative metric catalog (rejects excess fields and invalid ratios). */
export function defineMetricCatalog<const T extends MetricCatalog>(raw: T): Readonly<T> {
  const decoded = S.decodeUnknownSync(MetricCatalogSchema, { onExcessProperty: "error" })(raw);
  validateCatalogReferences(decoded);
  return Object.freeze(decoded) as Readonly<T>;
}

/** Select a validated per-feature or per-release measurement plan from a catalog. */
export function selectMeasurementPlan(
  catalog: MetricCatalog,
  metricIds: readonly string[],
  meta: { readonly id: string; readonly subject: string; readonly policy?: string },
): MeasurementPlan {
  const seen = new Set<string>();
  const metrics: MetricCatalog = {};
  for (const key of metricIds) {
    if (seen.has(key)) throw new Error(`Duplicate metric "${key}" in measurement plan`);
    if (!Object.hasOwn(catalog, key)) throw new Error(`Unknown metric "${key}"`);
    seen.add(key);
    metrics[key] = catalog[key]!;
  }
  const plan = S.decodeUnknownSync(MeasurementPlanSchema, { onExcessProperty: "error" })({
    ...meta,
    metrics,
  });
  validateCatalogReferences(plan.metrics);
  return plan;
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) =>
    v && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, (v as Record<string, unknown>)[k]]),
        )
      : v,
  );
}

/** Deterministic SHA-256 hex digest of a measurement plan for release-manifest pinning. */
export function measurementPlanDigest(plan: MeasurementPlan): string {
  const validated = S.decodeUnknownSync(MeasurementPlanSchema, { onExcessProperty: "error" })(plan);
  validateCatalogReferences(validated.metrics);
  return bytesToHex(sha256(utf8ToBytes(canonicalJson(validated))));
}

export function verifyMeasurementPlan(plan: MeasurementPlan, expectedDigest: string): boolean {
  return /^[a-f0-9]{64}$/.test(expectedDigest) && measurementPlanDigest(plan) === expectedDigest;
}

function requireCount(row: Readonly<Record<string, unknown>>, key: string): number {
  const value = row[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new Error(`Invalid count for metric "${key}"`);
  return value;
}

/**
 * Evaluate one metric from an observation row under a bound catalog/plan.
 * Ratio metrics return `null` (never `0`) when their denominator is zero,
 * and reject values outside `[0, 1]`.
 */
export function evaluateMetricContract(
  catalog: MetricCatalog,
  metricId: string,
  row: Readonly<Record<string, unknown>>,
): number | null {
  if (!Object.hasOwn(catalog, metricId))
    throw new Error(`Metric "${metricId}" is not bound to this measurement contract`);
  const def = catalog[metricId]!;
  if (isRatioMetric(def)) {
    const numerator = requireCount(row, def.numerator);
    const denominator = requireCount(row, def.denominator);
    if (denominator === 0) {
      if (numerator !== 0)
        throw new Error(`Invalid ratio for metric "${metricId}": non-zero numerator with zero denominator`);
      return null;
    }
    const ratio = numerator / denominator;
    if (!Number.isFinite(ratio) || ratio < 0 || ratio > 1)
      throw new Error(`Invalid ratio for metric "${metricId}": value outside [0, 1]`);
    return ratio;
  }
  return requireCount(row, metricId);
}

export type MetricSeriesEntry<Meta extends Record<string, unknown> = Record<string, unknown>> = Meta & {
  readonly value: number | null;
};

/** Evaluate a bound metric across a series of stage/version/variant observation rows. */
export function evaluateMetricSeries<
  Row extends Readonly<Record<string, unknown>>,
  Meta extends Record<string, unknown>,
>(
  plan: MeasurementPlan,
  metricId: string,
  rows: readonly Row[],
  projectMeta: (row: Row) => Meta,
): {
  readonly id: string;
  readonly planId: string;
  readonly digest: string;
  readonly definition: MetricDefinition;
  readonly values: MetricSeriesEntry<Meta>[];
} {
  if (!Object.hasOwn(plan.metrics, metricId))
    throw new Error(`Metric "${metricId}" is not bound to release plan "${plan.id}"`);
  return {
    id: metricId,
    planId: plan.id,
    digest: measurementPlanDigest(plan),
    definition: plan.metrics[metricId]!,
    values: rows.map((row) => ({
      ...projectMeta(row),
      value: evaluateMetricContract(plan.metrics, metricId, row),
    })),
  };
}

/** Check all guardrail metrics in a measurement plan against a single observation row. */
export function checkGuardrails(
  plan: MeasurementPlan,
  row: Readonly<Record<string, unknown>>,
): {
  readonly ok: boolean;
  readonly triggered: readonly { readonly id: string; readonly value: number; readonly thresholdMs?: number }[];
} {
  const triggered: { id: string; value: number; thresholdMs?: number }[] = [];
  for (const [id, def] of Object.entries(plan.metrics)) {
    if (def.role !== "guardrail") continue;
    const value = evaluateMetricContract(plan.metrics, id, row);
    if (value !== null && value > 0) {
      triggered.push({
        id,
        value,
        ...(!isRatioMetric(def) && def.thresholdMs !== undefined ? { thresholdMs: def.thresholdMs } : {}),
      });
    }
  }
  return { ok: triggered.length === 0, triggered };
}

/**
 * Standard rollout metric catalog covering exposure, guardrail (errors + slow >= 2000 ms),
 * and outcome ratio (`inviteConversion = guests / invites`, null when `invites === 0`).
 */
export const rolloutMetricCatalog = defineMetricCatalog({
  visitors: {
    role: "exposure",
    unit: "browsers",
    description: "Distinct browser assignments with an HTML exposure in the stage.",
  },
  sampled: {
    role: "exposure",
    unit: "browsers",
    description: "Distinct exposed non-staff browser assignments.",
  },
  exposures: {
    role: "exposure",
    unit: "responses",
    description: "HTML entry responses from the product gateway.",
  },
  requests: {
    role: "exposure",
    unit: "requests",
    description: "Measured product API calls at the gateway.",
  },
  errors: {
    role: "guardrail",
    unit: "responses",
    description: "Server errors observed by the gateway.",
  },
  slow: {
    role: "guardrail",
    unit: "responses",
    description: "Gateway responses at or above the latency limit.",
    thresholdMs: 2000,
  },
  invites: {
    role: "outcome",
    unit: "rooms",
    description: "Distinct rooms with an invite created.",
  },
  guests: {
    role: "outcome",
    unit: "rooms",
    description: "Invited rooms with a successful non-host join, attributed to the creating host.",
  },
  inviteConversion: {
    role: "outcome",
    unit: "fraction",
    description: "Share of invited rooms with a guest. Undefined when no invites were created.",
    numerator: "guests",
    denominator: "invites",
  },
});
