import type { MetricRef } from "./metrics.ts"
import type { EventRule, Measurement } from "./measurement.ts"
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
export type Context = {
  id: string
  attributes?: Record<string, Json>
  groups?: Record<string, { id: string; attributes?: Record<string, Json> }>
}
export type Operator =
  | "eq"
  | "neq"
  | "in"
  | "notIn"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "exists"
  | "contains"
  | "startsWith"
  | "endsWith"
  | "semverGte"
  | "semverLt"
  | "cidr"
export type Condition =
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition }
  | { segment: string }
  | { flag: string; variant: string }
  | { path: string; op: Operator; value: Json }
export type Variable = {
  key: string
  type: "boolean" | "number" | "string" | "json"
  schema?: boolean | Record<string, Json>
}
export type Variant = { key: string; name?: string; weight: number; value: Json }
export type Rule = {
  name: string
  when: Condition
  variant?: string
  weights?: Record<string, number>
  bucketBy?: string
  rollout?: number
  steps?: { at: string; rollout: number }[]
  ramp?: { start: string; end: string; from: number; to: number }
}
type MetricBase = {
  key: string
  direction: "increase" | "decrease"
  threshold: number
  /** Pin a catalog revision alongside its measured event binding. */
  definition?: MetricRef
}
export type NumericMetric = MetricBase & {
  aggregation: "sum" | "average"
  /** Clamp each unit's aggregate to [min, max] before comparing means. Missing events contribute zero. */
  min?: number
  max: number
  /** Three-letter currency label. All amounts and thresholds use these same units. */
  currency?: string
}
export type Metric = (MetricBase & { aggregation?: "binary" }) | NumericMetric
export type Experiment = {
  measurement?: Measurement
  id: string
  control: string
  primary: Metric
  guardrails?: Metric[]
  /** Descriptive metrics. Never used for sample planning or rollouts. */
  secondary?: Metric[]
  /** Defaults to sequential. Bayesian designs require binary outcomes. */
  inference?: "sequential" | "bayesian"
  windowHours: number
  minPerArm: number
  layer?: { key: string; start: number; end: number }
}
export type Flag = {
  key: string
  description?: string
  enabled: boolean
  browser?: boolean
  salt?: string
  group?: string
  variants: Variant[]
  variables?: Variable[]
  fallback: string
  rules: Rule[]
  eligibility?: Pick<Experiment, "id" | "layer">
  experiment?: Experiment
}
export type Config = {
  events?: Record<string, EventRule>
  analytics?: { sampleRate: number; retentionDays: number }
  segments: Record<string, Condition>
  flags: Flag[]
}
export type Decision = {
  variant: string
  variantName?: string
  variableKeys?: string[]
  value: Json
  reason: string
  rule?: string
  experiment?: string
  unit?: string
  trace?: string[]
}
