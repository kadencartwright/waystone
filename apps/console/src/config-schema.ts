import { Schema } from "effect"
import type { Condition, Config, Flag } from "@waystone/core/types"
import { ExperimentSchema, VariableSchema } from "./variant-form"

// These describe the serialized data, including uncommitted drafts. Applying
// a draft also checks domain invariants such as valid allocations and references.
export const Operators = Schema.Literals([
  "eq",
  "neq",
  "in",
  "notIn",
  "gt",
  "gte",
  "lt",
  "lte",
  "exists",
  "contains",
  "startsWith",
  "endsWith",
  "semverGte",
  "semverLt",
  "cidr",
])

const ConditionSchema: Schema.Codec<Condition> = Schema.suspend(() =>
  Schema.Union([
    Schema.Struct({ all: Schema.mutable(Schema.Array(ConditionSchema)) }),
    Schema.Struct({ any: Schema.mutable(Schema.Array(ConditionSchema)) }),
    Schema.Struct({ not: ConditionSchema }),
    Schema.Struct({ segment: Schema.String }),
    Schema.Struct({ flag: Schema.String, variant: Schema.String }),
    Schema.Struct({ path: Schema.String, op: Operators, value: Schema.MutableJson }),
  ]),
)
const Rule = Schema.Struct({
  name: Schema.String,
  when: ConditionSchema,
  variant: Schema.optionalKey(Schema.String),
  weights: Schema.optionalKey(Schema.Record(Schema.String, Schema.Number)),
  bucketBy: Schema.optionalKey(Schema.String),
  rollout: Schema.optionalKey(Schema.Number),
  steps: Schema.optionalKey(
    Schema.mutable(Schema.Array(Schema.Struct({ at: Schema.String, rollout: Schema.Number }))),
  ),
  ramp: Schema.optionalKey(
    Schema.Struct({ start: Schema.String, end: Schema.String, from: Schema.Number, to: Schema.Number }),
  ),
})
const Variant = Schema.Struct({
  key: Schema.String,
  name: Schema.optionalKey(Schema.String),
  weight: Schema.Number,
  value: Schema.MutableJson,
})
export const FlagSchema: Schema.Codec<Flag> = Schema.Struct({
  key: Schema.String,
  description: Schema.optionalKey(Schema.String),
  enabled: Schema.Boolean,
  browser: Schema.optionalKey(Schema.Boolean),
  salt: Schema.optionalKey(Schema.String),
  group: Schema.optionalKey(Schema.String),
  variants: Schema.mutable(Schema.Array(Variant)),
  variables: Schema.optionalKey(Schema.mutable(Schema.Array(VariableSchema))),
  fallback: Schema.String,
  rules: Schema.mutable(Schema.Array(Rule)),
  experiment: Schema.optionalKey(ExperimentSchema),
})
export const EventSource = Schema.Literals(["server", "browser", "either"])
export const Properties = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]),
)
export const EventMatch = Schema.Struct({
  event: Schema.String,
  source: EventSource,
  where: Schema.optionalKey(Properties),
})
const EventRule = Schema.Struct({
  ...EventMatch.fields,
  idProperty: Schema.optionalKey(Schema.String),
  valueProperty: Schema.optionalKey(Schema.String),
})
export const ConfigSchema: Schema.Codec<Config> = Schema.Struct({
  events: Schema.optionalKey(Schema.Record(Schema.String, EventRule)),
  analytics: Schema.optionalKey(Schema.Struct({ sampleRate: Schema.Number, retentionDays: Schema.Number })),
  segments: Schema.Record(Schema.String, ConditionSchema),
  flags: Schema.mutable(Schema.Array(FlagSchema)),
})
