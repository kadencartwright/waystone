import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Clock, Effect, Result, Schema, Struct } from "effect"
import { group, type UI, attribute } from "./view"
import { ConfigSchema, FlagSchema } from "./api"
import { ArrowUp, FlaskConical, Plus, Trash2 } from "./icons"
import { isNumeric, metricsFor } from "../core/measurement.js"
import { validateConfig } from "../core/engine.js"
import type { Condition, Config, Experiment, Flag, Metric, Rule, Variant } from "../core/types.js"
import { Alert, Modal, Toggle, errorText, pretty } from "./ui"
import {
  addVariant,
  buildVariant,
  draftVariant,
  finalizeRule,
  removeVariant,
  splitWeights,
  DraftVariant,
  ExperimentSchema,
  MetricSchema,
  VariableSchema,
} from "./variant-form"
import { ConfirmFlagChange, CustomSplit, VariantGrid } from "./variant-grid"

const experimentDefaults = (control: string): Experiment => ({
  id: "",
  control,
  primary: emptyMetric(),
  minPerArm: 500,
  windowHours: 24,
})
const emptyMetric = (): Metric => ({ key: "", direction: "increase", threshold: 0.01 })
export function newFlag(experiment: boolean): Flag {
  const base = { key: "", enabled: true, rules: [{ name: "Everyone", when: { all: [] } }] }
  return experiment
    ? {
        ...base,
        fallback: "control",
        variants: [
          { key: "control", weight: 5000, value: false },
          { key: "treatment", weight: 5000, value: true },
        ],
        experiment: experimentDefaults("control"),
      }
    : {
        ...base,
        fallback: "off",
        variants: [
          { key: "off", weight: 0, value: false },
          { key: "on", weight: 10000, value: true },
        ],
      }
}

const Operators = Schema.Literals([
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
const AudienceForm = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("everyone") }),
  Schema.Struct({ kind: Schema.Literal("segment"), segment: Schema.String }),
  Schema.Struct({ kind: Schema.Literal("flag"), flag: Schema.String, variant: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal("property"),
    path: Schema.String,
    op: Operators,
    value: Schema.String,
  }),
  Schema.Struct({ kind: Schema.Literal("custom"), json: Schema.String }),
])
type AudienceForm = typeof AudienceForm.Type
const Ramp = Schema.Struct({
  start: Schema.String,
  end: Schema.String,
  from: Schema.Number,
  to: Schema.Number,
})
const Steps = Schema.mutable(Schema.Array(Schema.Struct({ at: Schema.String, rollout: Schema.Number })))
const Weights = Schema.Record(Schema.String, Schema.Number)
const DraftRule = Schema.Struct({
  name: Schema.String,
  when: AudienceForm,
  variant: Schema.optionalKey(Schema.String),
  weights: Schema.optionalKey(Weights),
  bucketBy: Schema.optionalKey(Schema.String),
  rollout: Schema.optionalKey(Schema.Number),
  steps: Schema.optionalKey(Steps),
  ramp: Schema.optionalKey(Ramp),
})
const DraftForm = Schema.Struct({
  key: Schema.String,
  description: Schema.optionalKey(Schema.String),
  enabled: Schema.Boolean,
  browser: Schema.optionalKey(Schema.Boolean),
  salt: Schema.optionalKey(Schema.String),
  group: Schema.optionalKey(Schema.String),
  fallback: Schema.String,
  variants: Schema.mutable(Schema.Array(DraftVariant)),
  variables: Schema.optionalKey(Schema.mutable(Schema.Array(VariableSchema))),
  rules: Schema.mutable(Schema.Array(DraftRule)),
  experiment: Schema.optionalKey(ExperimentSchema),
})
type Form = typeof DraftForm.Type
type FormRule = typeof DraftRule.Type

const Tab = Schema.Literals(["Settings", "Targeting", "Experiment", "JSON"])
const Schedule = Schema.Literals(["fixed", "ramp", "steps"])
const MetricPosition = UiSchema.TaggedEnum({
  Primary: {},
  Guardrail: { index: Schema.Number },
  Secondary: { index: Schema.Number },
})
const FlagEditorProps = Schema.Struct({
  config: ConfigSchema,
  flag: FlagSchema,
  original: Schema.optional(Schema.String),
})
const FlagEditorModel = Schema.Struct({
  form: DraftForm,
  tab: Tab,
  selected: Schema.String,
  raw: Schema.String,
  error: Schema.String,
})
const FlagEditorEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
  Saved: { config: ConfigSchema },
})
const FlagEditorMessage = UiSchema.TaggedEnum({
  ClickedTab: { tab: Tab },
  UpdatedKey: { key: Schema.String },
  ToggledEnabled: {},
  UpdatedDescription: { description: Schema.String },
  ToggledBrowser: {},
  SelectedFallback: { fallback: Schema.String },
  RequestedVariantGridValues: {
    variants: Schema.mutable(Schema.Array(DraftVariant)),
    variables: Schema.NullOr(Schema.mutable(Schema.Array(VariableSchema))),
  },
  RequestedAddVariantGridColumn: { copy: Schema.NullOr(Schema.String) },
  RequestedRemoveVariantGridColumn: { id: Schema.String },
  FailedVariantGridConversion: { reason: Schema.String },
  CompletedConfirmRemoval: { id: Schema.String, confirmed: Schema.Boolean },
  UpdatedGroup: { group: Schema.String },
  ClickedAddRule: {},
  ClickedMoveRule: { index: Schema.Number },
  ClickedRemoveRule: { index: Schema.Number },
  UpdatedRuleName: { index: Schema.Number, name: Schema.String },
  UpdatedAudience: { index: Schema.Number, when: AudienceForm },
  UpdatedBucket: { index: Schema.Number, bucketBy: Schema.String },
  ChangedSchedule: { index: Schema.Number, kind: Schedule },
  CompletedReadScheduleTime: { index: Schema.Number, kind: Schedule, now: Schema.Number },
  SelectedServing: { index: Schema.Number, variant: Schema.String },
  UpdatedWeights: { index: Schema.Number, weights: Weights },
  UpdatedSteps: { index: Schema.Number, steps: Steps },
  UpdatedRamp: { index: Schema.Number, ramp: Ramp },
  UpdatedRollout: { index: Schema.Number, rollout: Schema.Number },
  ClickedStartExperiment: {},
  UpdatedExperimentId: { id: Schema.String },
  SelectedControl: { control: Schema.String },
  UpdatedWindow: { windowHours: Schema.Number },
  UpdatedMinimum: { minPerArm: Schema.Number },
  SelectedInference: { inference: Schema.Literals(["sequential", "bayesian"]) },
  UpdatedMetric: { position: MetricPosition, metric: MetricSchema },
  ClickedAddGuardrail: {},
  ClickedRemoveGuardrail: { index: Schema.Number },
  ClickedAddSecondary: {},
  ClickedRemoveSecondary: { index: Schema.Number },
  SelectedOutcome: { key: Schema.String, outcome: Schema.String },
  ToggledLayer: {},
  UpdatedLayerKey: { key: Schema.String },
  UpdatedLayerStart: { start: Schema.Number },
  UpdatedLayerEnd: { end: Schema.Number },
  SelectedWinner: { id: Schema.String },
  ClickedEndExperiment: {},
  CompletedConfirmEnd: { id: Schema.String, confirmed: Schema.Boolean },
  UpdatedJson: { raw: Schema.String },
  ClickedDelete: {},
  CompletedConfirmDelete: { confirmed: Schema.Boolean },
  RequestedCloseDialog: {},
  ClickedSave: {},
})
type FlagEditorMessage = typeof FlagEditorMessage.Type

const ReadScheduleTime = Command.make(
  "flags/ReadScheduleTime",
  { args: { index: Schema.Number, kind: Schedule } },
  ({ index, kind }) =>
    Effect.map(Clock.currentTimeMillis, (now) =>
      FlagEditorMessage.CompletedReadScheduleTime({ index, kind, now }),
    ),
)
const FlagEditorDef = Html.component({
  name: "FlagEditor",
  props: FlagEditorProps,
  model: FlagEditorModel,
  message: FlagEditorMessage,
  events: FlagEditorEvents,
})

function audience(condition: Condition): AudienceForm {
  if ("segment" in condition) return { kind: "segment", segment: condition.segment }
  if ("flag" in condition) return { kind: "flag", ...condition }
  if ("all" in condition && condition.all.length === 0) return { kind: "everyone" }
  if ("path" in condition) return { kind: "property", ...condition, value: JSON.stringify(condition.value) }
  return { kind: "custom", json: pretty(condition) }
}
function toForm(flag: Flag): Form {
  return {
    ...flag,
    variants: flag.variants.map((v) => draftVariant(v, flag.variables)),
    rules: flag.rules.map((r) => ({ ...r, when: audience(r.when) })),
  }
}
function parse(text: string, subject: string) {
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${subject} needs valid JSON. Wrap text in double quotes.`)
  }
}
function ruleValue(r: FormRule): Rule {
  const { when: w } = r
  if (w.kind === "everyone") return { ...r, when: { all: [] } }
  if (w.kind === "segment") return { ...r, when: { segment: w.segment } }
  if (w.kind === "flag") return { ...r, when: { flag: w.flag, variant: w.variant } }
  if (w.kind === "property") return { ...r, when: { path: w.path, op: w.op, value: parse(w.value, r.name) } }
  return { ...r, when: parse(w.json, r.name) }
}
function toFlag(form: Form): Flag {
  const key = (id: string) => form.variants.find((v) => v.id === id)!.key
  const result: Flag = {
    ...form,
    fallback: key(form.fallback),
    ...(form.experiment && { experiment: { ...form.experiment, control: key(form.experiment.control) } }),
    variants: form.variants.map((v) => buildVariant(v, form.variables)),
    rules: form.rules.map((r) => finalizeRule(ruleValue(r), form.variants)),
  }
  // A removed or renamed metric must not leave a stale route on a mapped draft.
  const measurement = result.experiment?.measurement
  if (result.experiment && measurement) {
    const names = new Set(metricsFor(result.experiment).map((m) => m.key))
    result.experiment.measurement = {
      ...measurement,
      outcomes: Object.fromEntries(Object.entries(measurement.outcomes).filter(([key]) => names.has(key))),
    }
  }
  // Omit cleared optional fields. JSON would silently replace invalid numbers with null.
  return JSON.parse(
    JSON.stringify(result, (_, value) => {
      if (typeof value === "number" && !Number.isFinite(value))
        throw new Error("Fill in all numeric fields with finite numbers.")
      return value
    }),
  )
}

function VariantSelect(
  h: UI<FlagEditorMessage>,
  {
    variants,
    value,
    change,
    label,
    weighted,
  }: {
    variants: Array<Pick<Variant, "key" | "name"> & { id?: string }>
    value?: string | undefined
    change: (v: string) => FlagEditorMessage
    label: string
    weighted?: boolean
  },
) {
  return h.label(
    label,
    h.select
      .attr("aria-label", label)
      .value(value ?? "")
      .on("change", (e) => change(e.value))
      .children(
        weighted && h.option.attr("value", "").children("Weighted split"),
        weighted && h.option.attr("value", "@custom").children("Custom split"),
        variants.map((v, i) =>
          h.option
            .attr("value", v.id ?? v.key)
            .key(String(i))
            .children(v.name ? `${v.name} (${v.key})` : v.key),
        ),
      ),
  )
}

function Numeric(
  h: UI<FlagEditorMessage>,
  {
    label,
    value,
    change,
    scale = 1,
    min,
    max,
  }: {
    label: string
    value: number
    change: (value: number) => FlagEditorMessage
    scale?: number
    min?: number
    max?: number
  },
) {
  return h.label(
    label,
    h.input
      .attr("type", "number")
      .attr("step", String(scale === 1 ? 1 : "any"))
      .attr("min", attribute(min))
      .attr("max", attribute(max))
      .value(String(Number.isFinite(value) ? Number((value / scale).toFixed(10)) : ""))
      .on("input", ({ value }) => {
        const n = value === "" ? NaN : Number(value) * scale
        return change(scale === 100 ? Math.round(n) : n)
      }),
  )
}

function Audience(
  h: UI<FlagEditorMessage>,
  {
    when,
    segments,
    flags,
    update,
  }: {
    when: FormRule["when"]
    segments: string[]
    flags: Flag[]
    update: (when: FormRule["when"]) => FlagEditorMessage
  },
) {
  return group(
    h.label(
      "Audience",
      h.select
        .value(when.kind)
        .on("change", (e) => {
          const kind = e.value
          return update(
            kind === "property"
              ? { kind, path: "attributes.country", op: "eq", value: '"CA"' }
              : kind === "segment"
                ? { kind, segment: segments[0] }
                : kind === "flag"
                  ? { kind, flag: flags[0].key, variant: flags[0].variants[0].key }
                  : kind === "custom"
                    ? { kind, json: pretty({ all: [{ path: "attributes.staff", op: "eq", value: true }] }) }
                    : { kind: "everyone" },
          )
        })
        .children(
          h.option.attr("value", "everyone").children("Everyone"),
          h.option.attr("value", "property").children("Match property"),
          segments.length > 0 && h.option.attr("value", "segment").children("Saved segment"),
          flags.length > 0 && h.option.attr("value", "flag").children("Flag prerequisite"),
          h.option.attr("value", "custom").children("Custom condition"),
        ),
    ),
    when.kind === "property" &&
      h.div.class("triple").children(
        h.label(
          "Property path",
          h.input.value(when.path).on("input", (e) => update({ ...when, path: e.value })),
        ),
        h.label(
          "Operator",
          h.select
            .value(when.op)
            .on("change", (e) =>
              Schema.is(Operators)(e.value) ? update({ ...when, op: e.value }) : undefined,
            )
            .children(Operators.literals.map((op) => h.option.key(op).children(op))),
        ),
        h.label(
          "Value (JSON)",
          h.input.value(when.value).on("input", (e) => update({ ...when, value: e.value })),
        ),
      ),
    when.kind === "segment" &&
      h.label(
        "Segment",
        h.select
          .value(when.segment)
          .on("change", (e) => update({ ...when, segment: e.value }))
          .children(segments.map((k) => h.option.key(k).children(k))),
      ),
    when.kind === "flag" &&
      h.div.class("columns").children(
        h.label(
          "Prerequisite",
          h.select
            .value(when.flag)
            .on("change", (e) => {
              const next = flags.find((f) => f.key === e.value)!
              return update({ ...when, flag: next.key, variant: next.variants[0].key })
            })
            .children(flags.map((f) => h.option.key(f.key).children(f.key))),
        ),
        VariantSelect(h, {
          label: "Must serve",
          variants: flags.find((f) => f.key === when.flag)?.variants ?? [],
          value: when.variant,
          change: (variant) => update({ ...when, variant }),
        }),
      ),
    when.kind === "custom" &&
      h.label(
        "Condition (JSON)",
        h.textarea
          .attr("spellcheck", "false")
          .attr("rows", "6")
          .value(when.json)
          .on("input", (e) => update({ ...when, json: e.value })),
      ),
  )
}

function Timestamp(
  h: UI<FlagEditorMessage>,
  {
    label,
    value,
    change,
  }: {
    label: string
    value: string
    change: (iso: string) => FlagEditorMessage
  },
) {
  const utc = Number.isFinite(Date.parse(value)) ? new Date(value).toISOString().slice(0, -1) : ""
  return h.label(
    label,
    h.input
      .attr("type", "datetime-local")
      .attr("step", "any")
      .value(utc)
      .on("input", (e) => change(e.value ? e.value + "Z" : "")),
  )
}

function changeSchedule(rule: FormRule, kind: typeof Schedule.Type, at: number): FormRule {
  const now = Math.floor(at / 60000) * 60000
  const base = Struct.omit(rule, ["rollout", "steps", "ramp"])
  const from = rule.ramp?.from ?? rule.steps?.[0].rollout ?? 0
  const to = rule.ramp?.to ?? rule.steps?.at(-1)?.rollout ?? rule.rollout ?? 10000
  const start = rule.ramp?.start ?? rule.steps?.[0].at ?? new Date(now).toISOString()
  const end =
    rule.ramp?.end ??
    (rule.steps && rule.steps.length > 1
      ? rule.steps.at(-1)!.at
      : new Date((Number.isFinite(Date.parse(start)) ? Date.parse(start) : now) + 86400000).toISOString())
  if (kind === "ramp") return { ...base, ramp: { start, end, from, to } }
  if (kind === "steps")
    return {
      ...base,
      steps: [
        { at: start, rollout: rule.ramp ? from : Math.min(1000, to) },
        { at: end, rollout: to },
      ],
    }
  return { ...base, rollout: to }
}

function ScheduledSteps(
  h: UI<FlagEditorMessage>,
  {
    steps,
    change,
  }: {
    steps: NonNullable<Rule["steps"]>
    change: (steps: NonNullable<Rule["steps"]>) => FlagEditorMessage
  },
) {
  const last = steps.at(-1)!
  return group(
    h.small(
      "Before the first step this rule serves 0%. Use increasing UTC times. Each step stays active until the next change.",
    ),
    steps.map((step, j) =>
      h.div
        .class("inline bottom")
        .key(String(j))
        .children(
          h.div.class("columns grow").children(
            Timestamp(h, {
              label: `Step ${j + 1} starts (UTC)`,
              value: step.at,
              change: (at) => change(steps.with(j, { ...step, at })),
            }),
            Numeric(h, {
              label: `Step ${j + 1} rollout (%)`,
              min: 0,
              max: 100,
              scale: 100,
              value: step.rollout,
              change: (rollout) => change(steps.with(j, { ...step, rollout })),
            }),
          ),
          h.button
            .class("icon ghost")
            .attr("aria-label", `Remove step ${j + 1}`)
            .disabled(steps.length === 1)
            .on("click", () => change(steps.filter((_, index) => index !== j)))
            .children(Trash2(h)),
        ),
    ),
    h.button
      .class("start")
      .disabled(steps.length >= 64 || !Number.isFinite(Date.parse(last.at)))
      .on("click", () =>
        change([
          ...steps,
          { at: new Date(Date.parse(last.at) + 86400000).toISOString(), rollout: last.rollout },
        ]),
      )
      .children(Plus(h), "Add step"),
  )
}

function Targeting(
  h: UI<FlagEditorMessage>,
  {
    form,
    config,
  }: {
    form: Form
    config: Config
  },
) {
  const rules = form.rules
  return group(
    h.p("The first matching rule that passes rollout wins. All other traffic receives the fallback."),
    !rules.length && Alert(h, { children: "No rules are defined. Everyone receives the fallback." }),
    h.label(
      "Bucket by group (optional)",
      h.input
        .attr("placeholder", "Leave blank to use the subject ID")
        .value(form.group ?? "")
        .on("input", ({ value }) => FlagEditorMessage.UpdatedGroup({ group: value })),
    ),
    rules.map((r, i) => {
      return h.div
        .class("card stack pad")
        .key(String(i))
        .children(
          h.div.class("between").children(
            h.h3("Rule ", String(i + 1)),
            h.div.class("inline").children(
              i > 0 &&
                h.button
                  .class("icon ghost")
                  .attr("title", "Move up")
                  .attr("aria-label", "Move up")
                  .on("click", FlagEditorMessage.ClickedMoveRule({ index: i }))
                  .children(ArrowUp(h)),
              h.button
                .class("icon ghost")
                .attr("aria-label", "Remove rule")
                .on("click", FlagEditorMessage.ClickedRemoveRule({ index: i }))
                .children(Trash2(h)),
            ),
          ),
          h.label(
            "Name",
            h.input
              .value(r.name)
              .on("input", ({ value }) => FlagEditorMessage.UpdatedRuleName({ index: i, name: value })),
          ),
          rules
            .slice(0, i)
            .some(
              (prev) =>
                prev.when.kind === "everyone" &&
                !prev.ramp &&
                !prev.steps &&
                !prev.bucketBy &&
                (prev.rollout ?? 10000) === 10000,
            ) &&
            Alert(h, {
              children: "An earlier rule matches everyone. Move this rule up to reach its audience.",
            }),
          Audience(h, {
            when: r.when,
            flags: config.flags.filter((f) => f.key !== form.key),
            segments: Object.keys(config.segments),
            update: (when) => FlagEditorMessage.UpdatedAudience({ index: i, when }),
          }),
          !form.experiment &&
            h.label(
              "Bucket by property (optional)",
              h.input
                .attr("placeholder", "attributes.accountId")
                .value(r.bucketBy ?? "")
                .attr("spellcheck", "false")
                .on("input", ({ value }) => FlagEditorMessage.UpdatedBucket({ index: i, bucketBy: value })),
              h.small(
                "Override the assignment ID for this rule’s rollout and variant. A missing property skips the rule.",
              ),
            ),
          h.div.class("columns").children(
            h.label(
              "Rollout schedule",
              h.select
                .attr("aria-label", "Rollout schedule")
                .value(r.steps ? "steps" : r.ramp ? "ramp" : "fixed")
                .on("change", ({ value }) =>
                  Schema.is(Schedule)(value)
                    ? FlagEditorMessage.ChangedSchedule({ index: i, kind: value })
                    : undefined,
                )
                .children(
                  h.option.attr("value", "fixed").children("Fixed percentage"),
                  h.option.attr("value", "ramp").children("Linear ramp"),
                  h.option.attr("value", "steps").children("Scheduled steps"),
                ),
            ),
            !form.experiment &&
              VariantSelect(h, {
                label: "Serve",
                variants: form.variants,
                value: r.weights ? "@custom" : r.variant,
                weighted: true,
                change: (variant) => FlagEditorMessage.SelectedServing({ index: i, variant }),
              }),
          ),
          r.weights &&
            CustomSplit(h, {
              index: i,
              variants: form.variants,
              weights: r.weights,
              change: (weights) => FlagEditorMessage.UpdatedWeights({ index: i, weights }),
            }),
          r.steps
            ? ScheduledSteps(h, {
                steps: r.steps,
                change: (steps) => FlagEditorMessage.UpdatedSteps({ index: i, steps }),
              })
            : r.ramp
              ? h.div.class("columns").children(
                  Timestamp(h, {
                    label: "Starts (UTC)",
                    value: r.ramp.start,
                    change: (start) =>
                      FlagEditorMessage.UpdatedRamp({ index: i, ramp: { ...r.ramp!, start } }),
                  }),
                  Timestamp(h, {
                    label: "Ends (UTC)",
                    value: r.ramp.end,
                    change: (end) => FlagEditorMessage.UpdatedRamp({ index: i, ramp: { ...r.ramp!, end } }),
                  }),
                  Numeric(h, {
                    label: "From (%)",
                    value: r.ramp.from,
                    scale: 100,
                    min: 0,
                    max: 100,
                    change: (from) => FlagEditorMessage.UpdatedRamp({ index: i, ramp: { ...r.ramp!, from } }),
                  }),
                  Numeric(h, {
                    label: "To (%)",
                    value: r.ramp.to,
                    scale: 100,
                    min: 0,
                    max: 100,
                    change: (to) => FlagEditorMessage.UpdatedRamp({ index: i, ramp: { ...r.ramp!, to } }),
                  }),
                )
              : Numeric(h, {
                  label: "Rollout (%)",
                  value: r.rollout ?? 10000,
                  scale: 100,
                  min: 0,
                  max: 100,
                  change: (rollout) => FlagEditorMessage.UpdatedRollout({ index: i, rollout }),
                }),
        )
    }),
    h.button.class("start").on("click", FlagEditorMessage.ClickedAddRule()).children(Plus(h), "Add rule"),
  )
}

type CatalogMetric = { source: string; metric: Metric }

function Amount(
  h: UI<FlagEditorMessage>,
  {
    label,
    value,
    min,
    max,
    change,
  }: {
    label: string
    value: number
    min: number
    max: number
    change: (value: number) => FlagEditorMessage
  },
) {
  return h.label(
    label,
    h.input
      .attr("type", "number")
      .attr("min", String(min))
      .attr("max", String(max))
      .attr("step", "any")
      .value(String(Number.isFinite(value) ? value : ""))
      .on("input", ({ value }) => change(value === "" ? NaN : Number(value))),
  )
}

function MetricFields(
  h: UI<FlagEditorMessage>,
  {
    metric,
    catalog,
    position,
  }: {
    metric: Metric
    catalog: CatalogMetric[]
    position: typeof MetricPosition.Type
  },
) {
  const numeric = metric.aggregation === "sum" || metric.aggregation === "average" ? metric : undefined
  const update = (metric: Metric) => FlagEditorMessage.UpdatedMetric({ position, metric })
  const guard = position._tag === "Guardrail"
  const secondary = position._tag === "Secondary"
  const role = secondary ? "Secondary" : guard ? "Guardrail" : "Primary"
  const threshold = guard ? "Max harm" : "Min gain"
  function changeKind(mode: string) {
    const { key, direction } = metric
    if (mode === "binary") return update({ key, direction, threshold: 0.01 })
    if (mode === "sum" || mode === "average")
      return update({
        ...numeric,
        key,
        direction,
        aggregation: mode,
        threshold: numeric?.threshold ?? 1,
        max: numeric?.max ?? 100,
      })
  }
  return h.div.class("card pad stack grow").children(
    h.div.class("columns").children(
      h.strong(role, " metric"),
      catalog.length > 0 &&
        h.select
          .attr("aria-label", `Reuse ${role.toLowerCase()} metric`)
          .value("")
          .on("change", (e) => {
            if (e.value) return update({ ...catalog[Number(e.value)].metric })
          })
          .children(
            h.option.attr("value", "").children("Copy a metric…"),
            catalog.map(({ source, metric: m }, i) =>
              h.option
                .attr("value", String(i))
                .key(String(i))
                .children(m.key, " · ", m.aggregation ?? "binary", " · ", source),
            ),
          ),
    ),
    h.div.class("columns").children(
      h.label(
        role,
        " event",
        h.input
          .attr("placeholder", guard ? "payment-failed" : "checkout")
          .value(metric.key)
          .on("input", (e) => update({ ...metric, key: e.value })),
      ),
      h.label(
        role,
        " aggregation",
        h.select
          .attr("aria-label", role + " aggregation")
          .value(metric.aggregation ?? "binary")
          .on("change", (e) => changeKind(e.value))
          .children(
            h.option.attr("value", "binary").children("Binary conversion"),
            h.option.attr("value", "sum").children("Sum per unit (e.g. revenue)"),
            h.option.attr("value", "average").children("Average per unit"),
          ),
      ),
      h.label(
        "Desired direction",
        h.select
          .attr("aria-label", "Desired direction")
          .value(metric.direction)
          .on("change", (e) =>
            update({ ...metric, direction: e.value === "increase" ? "increase" : "decrease" }),
          )
          .children(
            h.option.attr("value", "increase").children("Increase"),
            h.option.attr("value", "decrease").children("Decrease"),
          ),
      ),
      secondary
        ? h.small("Reported for context. No impact on recommendations.")
        : numeric
          ? Amount(h, {
              label: threshold + " (" + (numeric.currency || "units") + ")",
              value: metric.threshold,
              min: 0,
              max: numeric.max - (numeric.min ?? 0),
              change: (threshold) => update({ ...metric, threshold }),
            })
          : Numeric(h, {
              label: threshold + " (pp)",
              value: metric.threshold,
              scale: 0.01,
              min: 0,
              max: 100,
              change: (threshold) => update({ ...metric, threshold }),
            }),
    ),
    numeric &&
      group(
        h.div.class("triple").children(
          Amount(h, {
            label: role + " minimum",
            value: numeric.min ?? 0,
            min: -1e12,
            max: 0,
            change: (min) => update({ ...numeric, min }),
          }),
          Amount(h, {
            label: role + " maximum",
            value: numeric.max,
            min: 0,
            max: 1e12,
            change: (max) => update({ ...numeric, max }),
          }),
          h.label(
            "Currency (optional)",
            h.input
              .attr("placeholder", "USD")
              .attr("maxlength", "3")
              .value(numeric.currency ?? "")
              .on("input", (e) =>
                update(
                  e.value
                    ? { ...numeric, currency: e.value.toUpperCase() }
                    : Struct.omit(numeric, ["currency"]),
                ),
              ),
          ),
        ),
        h.small(
          "Each unit contributes its ",
          numeric.aggregation,
          ", clipped to these bounds. Include zero for units without events. Send a value and a unique event ID per observation. Currency is a display label only.",
        ),
      ),
  )
}

function ExperimentFields(
  h: UI<FlagEditorMessage>,
  {
    config,
    experiment: exp,
    variants,
  }: {
    config: Config
    experiment: Experiment
    variants: Array<Pick<Variant, "key" | "name"> & { id?: string }>
  },
) {
  const guards = exp.guardrails ?? []
  const secondary = exp.secondary ?? []
  const measurement = exp.measurement
  const catalog = config.flags.flatMap(({ experiment: design }) =>
    design ? metricsFor(design).map((metric) => ({ source: design.id, metric })) : [],
  )
  return group(
    h.p(
      "Published designs are locked to their experiment ID. Give a changed design a new ID to keep its results separate.",
    ),
    h.div.class("columns").children(
      h.label(
        "Experiment ID",
        h.input
          .attr("placeholder", "search-v1")
          .value(exp.id)
          .on("input", ({ value }) => FlagEditorMessage.UpdatedExperimentId({ id: value })),
      ),
      VariantSelect(h, {
        label: "Control",
        variants,
        value: exp.control,
        change: (control) => FlagEditorMessage.SelectedControl({ control }),
      }),
      Numeric(h, {
        label: "Conversion window (hours)",
        value: exp.windowHours,
        min: 1,
        max: 2160,
        change: (windowHours) => FlagEditorMessage.UpdatedWindow({ windowHours }),
      }),
      Numeric(h, {
        label: "Minimum per arm",
        value: exp.minPerArm,
        min: 1,
        change: (minPerArm) => FlagEditorMessage.UpdatedMinimum({ minPerArm }),
      }),
    ),
    h.label(
      "Inference method",
      h.select
        .attr("aria-label", "Inference method")
        .value(exp.inference ?? "sequential")
        .on("change", ({ value }) =>
          FlagEditorMessage.SelectedInference({
            inference: value === "bayesian" ? "bayesian" : "sequential",
          }),
        )
        .children(
          h.option.attr("value", "sequential").children("Sequential confidence intervals"),
          h.option.attr("value", "bayesian").children("Bayesian conversion rates"),
        ),
      h.small(
        exp.inference === "bayesian"
          ? "Use binary metrics only. Compare conversion rates with uniform priors and credible intervals."
          : "Use binary or bounded numeric metrics. Confidence intervals account for repeated looks.",
      ),
    ),
    h.h3("Success criteria"),
    MetricFields(h, { catalog, metric: exp.primary, position: MetricPosition.Primary() }),
    guards.map((metric, i) =>
      h.div
        .class("inline bottom")
        .key(String(i))
        .children(
          MetricFields(h, {
            catalog,
            position: MetricPosition.Guardrail({ index: i }),
            metric,
          }),
          h.button
            .attr("aria-label", "Remove guardrail")
            .class("icon ghost")
            .on("click", FlagEditorMessage.ClickedRemoveGuardrail({ index: i }))
            .children(Trash2(h)),
        ),
    ),
    h.small(
      "Binary thresholds use percentage points. Numeric thresholds use the same units as event values. Copied metrics can be adjusted independently.",
    ),
    h.button
      .class("start")
      .on("click", FlagEditorMessage.ClickedAddGuardrail())
      .children(Plus(h), "Add guardrail"),
    secondary.map((metric, i) =>
      h.div
        .class("inline bottom")
        .key(String(i))
        .children(
          MetricFields(h, {
            catalog,
            position: MetricPosition.Secondary({ index: i }),
            metric,
          }),
          h.button
            .attr("aria-label", "Remove secondary metric")
            .class("icon ghost")
            .on("click", FlagEditorMessage.ClickedRemoveSecondary({ index: i }))
            .children(Trash2(h)),
        ),
    ),
    h.button
      .class("start")
      .on("click", FlagEditorMessage.ClickedAddSecondary())
      .children(Plus(h), "Add secondary metric"),
    measurement &&
      h.section.class("card pad stack").children(
        h.h3("Outcome definitions"),
        h.small("Add event definitions in the Event catalog before mapping new metrics."),
        metricsFor(exp).map(
          (metric, i) =>
            metric.key &&
            h.label.key(String(i)).children(
              "Outcome for ",
              metric.key,
              h.select
                .value(measurement.outcomes[metric.key] ?? "")
                .on("change", ({ value }) =>
                  FlagEditorMessage.SelectedOutcome({ key: metric.key, outcome: value }),
                )
                .children(
                  h.option.attr("value", "").children("Choose a definition"),
                  Object.entries(config.events ?? {})
                    .filter(
                      ([, rule]) =>
                        !!rule.valueProperty === isNumeric(metric) &&
                        rule.event !== config.events?.[measurement.exposure]?.event &&
                        (!measurement.activation ||
                          rule.event !== config.events?.[measurement.activation]?.event),
                    )
                    .map(([name]) => h.option.attr("value", name).key(name).children(name)),
                ),
              metric.definition &&
                h.small("Pinned to ", metric.definition.key, " v", String(metric.definition.revision)),
            ),
        ),
      ),
    h.div.class("between").children(
      h.h3("Mutual exclusion layer"),
      Toggle(h, {
        label: "Use layer",
        on: Boolean(exp.layer),
        change: FlagEditorMessage.ToggledLayer(),
      }),
    ),
    exp.layer &&
      h.div.class("triple").children(
        h.label(
          "Layer key",
          h.input
            .value(exp.layer.key)
            .on("input", ({ value }) => FlagEditorMessage.UpdatedLayerKey({ key: value })),
        ),
        Numeric(h, {
          label: "Start (%)",
          scale: 100,
          min: 0,
          max: 100,
          value: exp.layer.start,
          change: (start) => FlagEditorMessage.UpdatedLayerStart({ start }),
        }),
        Numeric(h, {
          label: "End (%)",
          scale: 100,
          min: 0,
          max: 100,
          value: exp.layer.end,
          change: (end) => FlagEditorMessage.UpdatedLayerEnd({ end }),
        }),
      ),
  )
}

function checked({ config, original }: typeof FlagEditorProps.Type, next?: Flag) {
  const flags = config.flags.flatMap((f) => (f.key === original ? (next ? [next] : []) : [f]))
  if (!original && next) flags.push(next)
  return validateConfig({ ...config, flags })
}
function readFlag(raw: string): Flag {
  const next = JSON.parse(raw)
  if (!next || typeof next !== "object" || Array.isArray(next)) throw new Error("Enter a flag object.")
  return next
}

const clickedTab = FlagEditorDef.update("ClickedTab", ($, { tab }) => {
  const { model, props } = $
  if (tab === model.tab) return model
  return Result.match(
    Result.try(() => {
      if (tab === "JSON") return { ...model, raw: pretty(toFlag(model.form)) }
      if (model.tab !== "JSON") return model
      const flag = readFlag(model.raw)
      checked(props, flag)
      return { ...model, form: toForm(flag) }
    }),
    {
      onSuccess: (next) => $.set({ ...next, tab, error: "" }),
      onFailure: (error) => $.evolve({ error: errorText(error) }),
    },
  )
})

const clickedSave = FlagEditorDef.update("ClickedSave", ($) => {
  const { form, tab, raw } = $.model
  if (tab !== "JSON") {
    if (!form.key.trim()) return $.evolve({ tab: "Settings", error: "Choose a flag key." })
    if (form.experiment && (!form.experiment.id || !form.experiment.primary.key))
      return $.evolve({ tab: "Experiment", error: "Set an experiment ID and primary event." })
  }
  return Result.match(
    Result.try(() => checked($.props, tab === "JSON" ? readFlag(raw) : toFlag(form))),
    {
      onSuccess: (config) => $.emit(FlagEditorEvents.Saved({ config })),
      onFailure: (error) => $.evolve({ error: errorText(error) }),
    },
  )
})

function withoutVariant(form: Form, id: string): Form {
  const variant = form.variants.find((v) => v.id === id)
  if (!variant) throw new Error("Choose a variant to remove.")
  if (form.experiment?.control === id) throw new Error("Select another control before removing this variant.")
  const next = removeVariant(form.variants, form.rules, variant)
  return { ...form, ...next, fallback: form.fallback === id ? next.variants[0].id : form.fallback }
}

const clickedStartExperiment = FlagEditorDef.update("ClickedStartExperiment", ($) => {
  const { form } = $.model
  if (form.variants.length < 2 || form.variants.some((v) => !(v.weight > 0)))
    return $.evolve({
      error: "In Settings, give at least two variants traffic. Every variant needs a positive weight.",
    })
  if (form.rules.some((r) => r.bucketBy))
    return $.evolve({
      error:
        "In Targeting, remove property bucketing from each rule. Experiments require a shared subject or group ID.",
    })
  if (form.rules.some((r) => r.weights || r.variant))
    return $.evolve({
      error:
        "In Targeting, set Serve to Weighted split for every rule. Experiments require one shared split.",
    })
  return $.evolve({
    form: { ...form, experiment: experimentDefaults(form.fallback) },
    selected: "",
    error: "",
  })
})

const clickedEndExperiment = FlagEditorDef.update("ClickedEndExperiment", ($) => {
  const chosen = $.model.form.variants.find((v) => v.id === $.model.selected)
  if (!chosen) return $.evolve({ error: "Select a variant to serve." })
  return $.run(
    ConfirmFlagChange.make({
      prompt: `Serve ${chosen.key} to all matching traffic after publication? This ends enrollment and removes any layer restriction. The fallback stays unchanged.`,
    }).pipe(Command.map((confirmed) => FlagEditorMessage.CompletedConfirmEnd({ id: chosen.id, confirmed }))),
  )
})

const editorUpdate = FlagEditorDef.update(($, message) => {
  const { form } = $.model
  const { rules, variants, experiment } = form
  const changed = (form: Form) => $.evolve({ form, error: "" })
  const editRule = (index: number, rule: FormRule) => changed({ ...form, rules: rules.with(index, rule) })
  const study = (edit: (current: Experiment) => Experiment) =>
    experiment ? changed({ ...form, experiment: edit(experiment) }) : $.model
  const editLayer = (patch: Partial<NonNullable<Experiment["layer"]>>) =>
    study((e) => (e.layer ? { ...e, layer: { ...e.layer, ...patch } } : e))
  return FlagEditorMessage.match(message, {
    ClickedTab: (tab) => clickedTab($, tab),
    ClickedSave: (save) => clickedSave($, save),
    RequestedCloseDialog: () => $.emit(FlagEditorEvents.RequestedClose()),
    UpdatedKey: ({ key }) => changed({ ...form, key }),
    ToggledEnabled: () => changed({ ...form, enabled: !form.enabled }),
    UpdatedDescription: ({ description }) => changed({ ...form, description }),
    ToggledBrowser: () => changed(form.browser ? Struct.omit(form, ["browser"]) : { ...form, browser: true }),
    SelectedFallback: ({ fallback }) => changed({ ...form, fallback }),
    UpdatedJson: ({ raw }) => $.evolve({ raw, error: "" }),
    RequestedVariantGridValues: ({ variables, variants }) =>
      changed(
        variables ? { ...form, variables, variants } : { ...Struct.omit(form, ["variables"]), variants },
      ),
    RequestedAddVariantGridColumn: ({ copy }) =>
      changed({
        ...form,
        ...addVariant(
          variants,
          rules,
          form.variables,
          variants.find((v) => v.id === copy),
        ),
      }),
    FailedVariantGridConversion: ({ reason }) => $.evolve({ error: reason }),
    RequestedRemoveVariantGridColumn: ({ id }) => {
      const variant = variants.find((v) => v.id === id)
      if (!variant) return $.model
      const result = Result.try(() => withoutVariant(form, id))
      if (Result.isFailure(result)) return $.evolve({ error: errorText(result.failure) })
      return $.run(
        ConfirmFlagChange.make({
          prompt: `Remove ${variant.key}? Its traffic will be shared equally among the remaining variants.`,
        }).pipe(Command.map((confirmed) => FlagEditorMessage.CompletedConfirmRemoval({ id, confirmed }))),
      )
    },
    CompletedConfirmRemoval: ({ id, confirmed }) =>
      !confirmed
        ? $.model
        : Result.match(
            Result.try(() => withoutVariant(form, id)),
            {
              onSuccess: changed,
              onFailure: (error) => $.evolve({ error: errorText(error) }),
            },
          ),
    UpdatedGroup: ({ group }) => changed(group ? { ...form, group } : Struct.omit(form, ["group"])),
    ClickedAddRule: () =>
      changed({
        ...form,
        rules: [...rules, { name: `Rule ${rules.length + 1}`, when: { kind: "everyone" } }],
      }),
    ClickedMoveRule: ({ index }) =>
      changed({ ...form, rules: rules.with(index - 1, rules[index]).with(index, rules[index - 1]) }),
    ClickedRemoveRule: ({ index }) => changed({ ...form, rules: rules.filter((_, i) => i !== index) }),
    UpdatedRuleName: ({ index, name }) => editRule(index, { ...rules[index], name }),
    UpdatedAudience: ({ index, when }) => editRule(index, { ...rules[index], when }),
    UpdatedBucket: ({ index, bucketBy }) =>
      editRule(index, bucketBy ? { ...rules[index], bucketBy } : Struct.omit(rules[index], ["bucketBy"])),
    ChangedSchedule: ({ index, kind }) => $.run(ReadScheduleTime.make({ index, kind })),
    CompletedReadScheduleTime: ({ index, kind, now }) =>
      editRule(index, changeSchedule(rules[index], kind, now)),
    SelectedServing: ({ index, variant }) => {
      const base = Struct.omit(rules[index], ["variant", "weights"])
      return editRule(
        index,
        variant === "@custom"
          ? { ...base, weights: splitWeights(variants) }
          : variant
            ? { ...base, variant }
            : base,
      )
    },
    UpdatedWeights: ({ index, weights }) => editRule(index, { ...rules[index], weights }),
    UpdatedSteps: ({ index, steps }) => editRule(index, { ...rules[index], steps }),
    UpdatedRamp: ({ index, ramp }) => editRule(index, { ...rules[index], ramp }),
    UpdatedRollout: ({ index, rollout }) => editRule(index, { ...rules[index], rollout }),
    ClickedStartExperiment: (start) => clickedStartExperiment($, start),
    UpdatedExperimentId: ({ id }) => study((e) => ({ ...e, id })),
    SelectedControl: ({ control }) => study((e) => ({ ...e, control })),
    UpdatedWindow: ({ windowHours }) => study((e) => ({ ...e, windowHours })),
    UpdatedMinimum: ({ minPerArm }) => study((e) => ({ ...e, minPerArm })),
    SelectedInference: ({ inference }) => study((e) => ({ ...e, inference })),
    UpdatedMetric: ({ position, metric }) =>
      study((e) =>
        MetricPosition.match(position, {
          Primary: () => ({ ...e, primary: metric }),
          Guardrail: ({ index }) => ({ ...e, guardrails: (e.guardrails ?? []).with(index, metric) }),
          Secondary: ({ index }) => ({ ...e, secondary: (e.secondary ?? []).with(index, metric) }),
        }),
      ),
    ClickedAddGuardrail: () => study((e) => ({ ...e, guardrails: [...(e.guardrails ?? []), emptyMetric()] })),
    ClickedRemoveGuardrail: ({ index }) =>
      study((e) => ({ ...e, guardrails: (e.guardrails ?? []).filter((_, i) => i !== index) })),
    ClickedAddSecondary: () =>
      study((e) => ({ ...e, secondary: [...(e.secondary ?? []), { ...emptyMetric(), threshold: 0 }] })),
    ClickedRemoveSecondary: ({ index }) =>
      study((e) => ({ ...e, secondary: (e.secondary ?? []).filter((_, i) => i !== index) })),
    SelectedOutcome: ({ key, outcome }) =>
      study((e) =>
        e.measurement
          ? {
              ...e,
              measurement: { ...e.measurement, outcomes: { ...e.measurement.outcomes, [key]: outcome } },
            }
          : e,
      ),
    ToggledLayer: () =>
      study((e) =>
        e.layer ? Struct.omit(e, ["layer"]) : { ...e, layer: { key: "", start: 0, end: 10000 } },
      ),
    UpdatedLayerKey: ({ key }) => editLayer({ key }),
    UpdatedLayerStart: ({ start }) => editLayer({ start }),
    UpdatedLayerEnd: ({ end }) => editLayer({ end }),
    SelectedWinner: ({ id }) => $.evolve({ selected: id }),
    ClickedEndExperiment: (end) => clickedEndExperiment($, end),
    CompletedConfirmEnd: ({ id, confirmed }) =>
      !confirmed
        ? $.model
        : $.evolve({
            form: {
              ...Struct.omit(form, ["experiment"]),
              variants: variants.map((v) => ({ ...v, weight: v.id === id ? 10000 : 0 })),
            },
            tab: "Settings",
            selected: "",
            error: "",
          }),
    ClickedDelete: () =>
      $.run(
        ConfirmFlagChange.make({
          prompt: `Remove flag ${$.props.original} from the draft?`,
        }).pipe(Command.map((confirmed) => FlagEditorMessage.CompletedConfirmDelete({ confirmed }))),
      ),
    CompletedConfirmDelete: ({ confirmed }) =>
      !confirmed
        ? $.model
        : Result.match(
            Result.try(() => checked($.props)),
            {
              onSuccess: (config) => $.emit(FlagEditorEvents.Saved({ config })),
              onFailure: (error) => $.evolve({ error: errorText(error) }),
            },
          ),
  })
})

const editorView = FlagEditorDef.view((h, { form, tab, selected, raw, error }) => {
  const { config, original } = h.props
  const { variants } = form
  const subject = form.experiment ? "experiment" : "flag"
  const close = FlagEditorMessage.RequestedCloseDialog()
  return Modal(h, {
    title: original ? `Edit ${subject}` : `New ${subject}`,
    label: original,
    close,
    wide: true,
    children: group(
      h.div.class("tabs").children(
        Tab.literals.map((name) =>
          h.button
            .attr("aria-pressed", tab === name ? "true" : "false")
            .on("click", FlagEditorMessage.ClickedTab({ tab: name }))
            .key(name)
            .children(name),
        ),
      ),
      h.div
        .class("modal-body stack")
        .key(tab)
        .children(
          tab === "Settings" &&
            group(
              h.div.class("inline bottom").children(
                h.label.class("grow").children(
                  "Flag key",
                  h.input
                    .value(form.key)
                    .attr("placeholder", "checkout-redesign")
                    .attr("spellcheck", "false")
                    .on("input", ({ value }) => FlagEditorMessage.UpdatedKey({ key: value })),
                ),
                h.div.class("inline status").children(
                  Toggle(h, {
                    on: form.enabled,
                    label: "Enabled",
                    change: FlagEditorMessage.ToggledEnabled(),
                  }),
                  form.enabled ? "Enabled" : "Disabled",
                ),
              ),
              h.label(
                "Description",
                h.input
                  .value(form.description ?? "")
                  .attr("placeholder", "What does this flag control?")
                  .on("input", ({ value }) => FlagEditorMessage.UpdatedDescription({ description: value })),
              ),
              h.div.class("between").children(
                h.div(
                  h.h3("Browser access"),
                  h.small(
                    "Allow this flag’s payload in scoped browser sessions. Keep sensitive values server-only.",
                  ),
                ),
                Toggle(h, {
                  label: "Allow browser access",
                  on: !!form.browser,
                  change: FlagEditorMessage.ToggledBrowser(),
                }),
              ),
              VariantGrid(h, {
                props: {
                  existing: Boolean(original),
                  flagKey: form.key,
                  variables: form.variables ?? null,
                  variants,
                  reserved: config.flags
                    .filter((f) => f.key !== original)
                    .flatMap((f) => f.variables?.map((v) => v.key) ?? []),
                  experiment: Boolean(form.experiment),
                },
                onEmit: {
                  RequestedGrid: ({ variants, variables }) =>
                    FlagEditorMessage.RequestedVariantGridValues({ variants, variables }),
                  RequestedAdd: ({ copy }) => FlagEditorMessage.RequestedAddVariantGridColumn({ copy }),
                  RequestedRemove: ({ id }) => FlagEditorMessage.RequestedRemoveVariantGridColumn({ id }),
                  FailedConversion: ({ reason }) => FlagEditorMessage.FailedVariantGridConversion({ reason }),
                },
              }),
              VariantSelect(h, {
                label: "Fallback when disabled or unmatched",
                value: form.fallback,
                variants,
                change: (fallback) => FlagEditorMessage.SelectedFallback({ fallback }),
              }),
              h.p(
                "Use Targeting to set rollout and audiences. The default rule sends everyone through the variant split.",
              ),
            ),
          tab === "Targeting" && Targeting(h, { form, config }),
          tab === "Experiment" &&
            (form.experiment
              ? group(
                  ExperimentFields(h, {
                    config,
                    experiment: form.experiment,
                    variants,
                  }),
                  h.section.class("card stack pad").children(
                    h.h3("End experiment"),
                    h.p(
                      "Keep all values and targeting rules. After publication one variant gets all matching traffic, including units outside the experiment layer. Past results remain available by experiment ID.",
                    ),
                    h.label(
                      "Variant to keep",
                      h.select
                        .attr("aria-label", "Variant to keep")
                        .value(selected)
                        .on("change", ({ value }) => FlagEditorMessage.SelectedWinner({ id: value }))
                        .children(
                          h.option.attr("value", "").children("Select a variant"),
                          variants.map((v) =>
                            h.option
                              .attr("value", v.id)
                              .key(v.id)
                              .children(v.name ?? v.key, " ", v.name && "(" + v.key + ")"),
                          ),
                        ),
                    ),
                    h.button
                      .class("start")
                      .disabled(!selected)
                      .on("click", FlagEditorMessage.ClickedEndExperiment())
                      .children("End and serve variant"),
                  ),
                )
              : [
                  h.h3("Test these variants"),
                  h.p(
                    "Measure one conversion event and optional guardrails. Each audience uses the same weighted split. Give every variant traffic in Settings and remove forced variants and custom splits in Targeting.",
                  ),
                  h.p(
                    "Adding an experiment ID changes assignment buckets. Review the impact in Simulator before publishing.",
                  ),
                  h.button
                    .class("start")
                    .on("click", FlagEditorMessage.ClickedStartExperiment())
                    .children(FlaskConical(h), "Set up experiment"),
                ]),
          tab === "JSON" &&
            h.textarea
              .attr("rows", "20")
              .attr("aria-label", "Flag JSON")
              .attr("spellcheck", "false")
              .value(raw)
              .on("input", ({ value }) => FlagEditorMessage.UpdatedJson({ raw: value })),
        ),
      h.footer(
        error && Alert(h, { children: error }),
        original &&
          h.button
            .class("danger")
            .on("click", FlagEditorMessage.ClickedDelete())
            .children(Trash2(h), "Delete"),
        h.button.on("click", close).children("Cancel"),
        h.button.class("primary").on("click", FlagEditorMessage.ClickedSave()).children("Save draft"),
      ),
    ),
  })
})

export const FlagEditor = FlagEditorDef.make({
  init: ({ props }) => ({
    form: toForm(props.flag),
    tab: "Settings" as const,
    selected: "",
    raw: "",
    error: "",
  }),
  update: editorUpdate,
  view: editorView,
}).pipe(Component.provide(ConfirmFlagChange.layer))
