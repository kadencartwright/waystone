import { group, type UI, type DomEvent, handle, attribute } from "./view"
import { screen } from "./screen"
import { ArrowUp, FlaskConical, Plus, Trash2 } from "./icons"
import { isNumeric, metricsFor } from "../core/measurement.js"
import { validateConfig } from "../core/engine.js"
import type { Condition, Config, Experiment, Flag, Metric, Operator, Rule, Variant } from "../core/types.js"
import { Alert, Modal, Toggle, errorText, pretty } from "./ui"
import {
  addVariant,
  buildVariant,
  draftVariant,
  finalizeRule,
  removeVariant,
  splitWeights,
  type DraftVariant,
} from "./variant-form"
import { CustomSplit, VariantGrid } from "./variant-grid"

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

type AudienceForm =
  | { kind: "everyone" }
  | { kind: "segment"; segment: string }
  | { kind: "flag"; flag: string; variant: string }
  | { kind: "property"; path: string; op: Operator; value: string }
  | { kind: "custom"; json: string }
function audience(condition: Condition): AudienceForm {
  if ("segment" in condition) return { kind: "segment", segment: condition.segment }
  if ("flag" in condition) return { kind: "flag", ...condition }
  if ("all" in condition && condition.all.length === 0) return { kind: "everyone" }
  if ("path" in condition) return { kind: "property", ...condition, value: JSON.stringify(condition.value) }
  return { kind: "custom", json: pretty(condition) }
}
function toForm(flag: Flag) {
  return {
    ...flag,
    variants: flag.variants.map((v) => draftVariant(v, flag.variables)),
    rules: flag.rules.map((r) => ({ ...r, when: audience(r.when) })),
  }
}
type Form = ReturnType<typeof toForm>
type FormRule = Form["rules"][number]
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
    experiment: form.experiment && { ...form.experiment, control: key(form.experiment.control) },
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
  h: UI,
  {
    variants,
    value,
    change,
    label,
    weighted,
  }: {
    variants: Array<Pick<Variant, "key" | "name"> & { id?: string }>
    value?: string
    change: (v: string) => void
    label: string
    weighted?: boolean
  },
) {
  return h.label(
    label,
    h.select
      .attr("aria-label", label)
      .value(value ?? "")
      .on(
        "change",
        handle((e) => change(e.value)),
      )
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
  h: UI,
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
    change: (value: number) => void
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
      .prop("oninput", (e: DomEvent<HTMLInputElement>) => {
        const n = e.target.valueAsNumber * scale
        change(scale === 100 ? Math.round(n) : n)
      }),
  )
}

const operators: Operator[] = [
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
]
function Audience(
  h: UI,
  {
    when,
    segments,
    flags,
    update,
  }: {
    when: FormRule["when"]
    segments: string[]
    flags: Flag[]
    update: (when: FormRule["when"]) => void
  },
) {
  return group(
    h.label(
      "Audience",
      h.select
        .value(when.kind)
        .on(
          "change",
          handle((e) => {
            const kind = e.value
            update(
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
          }),
        )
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
          h.input.value(when.path).on(
            "input",
            handle((e) => update({ ...when, path: e.value })),
          ),
        ),
        h.label(
          "Operator",
          h.select
            .value(when.op)
            .on(
              "change",
              handle((e) => update({ ...when, op: e.value as Operator })),
            )
            .children(operators.map((op) => h.option.key(op).children(op))),
        ),
        h.label(
          "Value (JSON)",
          h.input.value(when.value).on(
            "input",
            handle((e) => update({ ...when, value: e.value })),
          ),
        ),
      ),
    when.kind === "segment" &&
      h.label(
        "Segment",
        h.select
          .value(when.segment)
          .on(
            "change",
            handle((e) => update({ ...when, segment: e.value })),
          )
          .children(segments.map((k) => h.option.key(k).children(k))),
      ),
    when.kind === "flag" &&
      h.div.class("columns").children(
        h.label(
          "Prerequisite",
          h.select
            .value(when.flag)
            .on(
              "change",
              handle((e) => {
                const next = flags.find((f) => f.key === e.value)!
                update({ ...when, flag: next.key, variant: next.variants[0].key })
              }),
            )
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
          .on(
            "input",
            handle((e) => update({ ...when, json: e.value })),
          ),
      ),
  )
}

function Timestamp(
  h: UI,
  {
    label,
    value,
    change,
  }: {
    label: string
    value: string
    change: (iso: string) => void
  },
) {
  const utc = Number.isFinite(Date.parse(value)) ? new Date(value).toISOString().slice(0, -1) : ""
  return h.label(
    label,
    h.input
      .attr("type", "datetime-local")
      .attr("step", "any")
      .value(utc)
      .on(
        "input",
        handle((e) => change(e.value ? e.value + "Z" : "")),
      ),
  )
}

function changeSchedule(rule: FormRule, kind: string): Partial<FormRule> {
  const now = Math.floor(Date.now() / 60000) * 60000
  const from = rule.ramp?.from ?? rule.steps?.[0].rollout ?? 0
  const to = rule.ramp?.to ?? rule.steps?.at(-1)?.rollout ?? rule.rollout ?? 10000
  const start = rule.ramp?.start ?? rule.steps?.[0].at ?? new Date(now).toISOString()
  const end =
    rule.ramp?.end ??
    (rule.steps && rule.steps.length > 1
      ? rule.steps.at(-1)!.at
      : new Date((Number.isFinite(Date.parse(start)) ? Date.parse(start) : now) + 86400000).toISOString())
  if (kind === "ramp") return { rollout: undefined, steps: undefined, ramp: { start, end, from, to } }
  if (kind === "steps")
    return {
      rollout: undefined,
      ramp: undefined,
      steps: [
        { at: start, rollout: rule.ramp ? from : Math.min(1000, to) },
        { at: end, rollout: to },
      ],
    }
  return { rollout: to, ramp: undefined, steps: undefined }
}

function ScheduledSteps(
  h: UI,
  {
    steps,
    change,
  }: {
    steps: NonNullable<Rule["steps"]>
    change: (steps: NonNullable<Rule["steps"]>) => void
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
            .on(
              "click",
              handle(() => change(steps.filter((_, index) => index !== j))),
            )
            .children(Trash2(h)),
        ),
    ),
    h.button
      .class("start")
      .disabled(steps.length >= 64 || !Number.isFinite(Date.parse(last.at)))
      .on(
        "click",
        handle(() =>
          change([
            ...steps,
            { at: new Date(Date.parse(last.at) + 86400000).toISOString(), rollout: last.rollout },
          ]),
        ),
      )
      .children(Plus(h), "Add step"),
  )
}

function Targeting(
  h: UI,
  {
    form,
    config,
    update,
  }: {
    form: Form
    config: Config
    update: (patch: Partial<Form>) => void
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
        .on(
          "input",
          handle((e) => update({ group: e.value || undefined })),
        ),
    ),
    rules.map((r, i) => {
      const patch = (p: Partial<FormRule>) => update({ rules: rules.with(i, { ...r, ...p }) })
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
                  .on(
                    "click",
                    handle(() => update({ rules: rules.with(i - 1, r).with(i, rules[i - 1]) })),
                  )
                  .children(ArrowUp(h)),
              h.button
                .class("icon ghost")
                .attr("aria-label", "Remove rule")
                .on(
                  "click",
                  handle(() => update({ rules: rules.filter((v) => v !== r) })),
                )
                .children(Trash2(h)),
            ),
          ),
          h.label(
            "Name",
            h.input.value(r.name).on(
              "input",
              handle((e) => patch({ name: e.value })),
            ),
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
            update: (when) => patch({ when }),
          }),
          !form.experiment &&
            h.label(
              "Bucket by property (optional)",
              h.input
                .attr("placeholder", "attributes.accountId")
                .value(r.bucketBy ?? "")
                .attr("spellcheck", "false")
                .on(
                  "input",
                  handle((e) => patch({ bucketBy: e.value || undefined })),
                ),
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
                .on(
                  "change",
                  handle((e) => patch(changeSchedule(r, e.value))),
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
                change: (variant) =>
                  patch(
                    variant === "@custom"
                      ? { variant: undefined, weights: splitWeights(form.variants) }
                      : { variant: variant || undefined, weights: undefined },
                  ),
              }),
          ),
          r.weights &&
            CustomSplit(h, {
              index: i,
              variants: form.variants,
              weights: r.weights,
              change: (weights) => patch({ weights }),
            }),
          r.steps
            ? ScheduledSteps(h, { steps: r.steps, change: (steps) => patch({ steps }) })
            : r.ramp
              ? h.div.class("columns").children(
                  Timestamp(h, {
                    label: "Starts (UTC)",
                    value: r.ramp.start,
                    change: (start) => patch({ ramp: { ...r.ramp!, start } }),
                  }),
                  Timestamp(h, {
                    label: "Ends (UTC)",
                    value: r.ramp.end,
                    change: (end) => patch({ ramp: { ...r.ramp!, end } }),
                  }),
                  Numeric(h, {
                    label: "From (%)",
                    value: r.ramp.from,
                    scale: 100,
                    min: 0,
                    max: 100,
                    change: (from) => patch({ ramp: { ...r.ramp!, from } }),
                  }),
                  Numeric(h, {
                    label: "To (%)",
                    value: r.ramp.to,
                    scale: 100,
                    min: 0,
                    max: 100,
                    change: (to) => patch({ ramp: { ...r.ramp!, to } }),
                  }),
                )
              : Numeric(h, {
                  label: "Rollout (%)",
                  value: r.rollout ?? 10000,
                  scale: 100,
                  min: 0,
                  max: 100,
                  change: (rollout) => patch({ rollout }),
                }),
        )
    }),
    h.button
      .class("start")
      .on(
        "click",
        handle(() =>
          update({ rules: [...rules, { name: `Rule ${rules.length + 1}`, when: { kind: "everyone" } }] }),
        ),
      )
      .children(Plus(h), "Add rule"),
  )
}

type CatalogMetric = { source: string; metric: Metric }

function Amount(
  h: UI,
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
    change: (value: number) => void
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
      .prop("oninput", (e: DomEvent<HTMLInputElement>) => change(e.target.valueAsNumber)),
  )
}

function MetricFields(
  h: UI,
  {
    metric,
    catalog,
    guard,
    secondary,
    update,
  }: {
    metric: Metric
    catalog: CatalogMetric[]
    guard?: boolean
    secondary?: boolean
    update: (m: Metric) => void
  },
) {
  const numeric = metric.aggregation === "sum" || metric.aggregation === "average" ? metric : undefined
  const role = secondary ? "Secondary" : guard ? "Guardrail" : "Primary"
  const threshold = guard ? "Max harm" : "Min gain"
  function changeKind(mode: string) {
    const { key, direction } = metric
    if (mode === "binary") update({ key, direction, threshold: 0.01 })
    if (mode === "sum" || mode === "average")
      update({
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
          .on(
            "change",
            handle((e) => {
              if (e.value) update({ ...catalog[Number(e.value)].metric })
            }),
          )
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
          .on(
            "input",
            handle((e) => update({ ...metric, key: e.value })),
          ),
      ),
      h.label(
        role,
        " aggregation",
        h.select
          .attr("aria-label", role + " aggregation")
          .value(metric.aggregation ?? "binary")
          .on(
            "change",
            handle((e) => changeKind(e.value)),
          )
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
          .on(
            "change",
            handle((e) => update({ ...metric, direction: e.value as Metric["direction"] })),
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
              .on(
                "input",
                handle((e) => update({ ...numeric, currency: e.value.toUpperCase() || undefined })),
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
  h: UI,
  {
    config,
    experiment: exp,
    variants,
    update,
  }: {
    config: Config
    experiment: Experiment
    variants: Array<Pick<Variant, "key" | "name"> & { id?: string }>
    update: (patch: Partial<Experiment>) => void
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
          .on(
            "input",
            handle((e) => update({ id: e.value })),
          ),
      ),
      VariantSelect(h, {
        label: "Control",
        variants,
        value: exp.control,
        change: (control) => update({ control }),
      }),
      Numeric(h, {
        label: "Conversion window (hours)",
        value: exp.windowHours,
        min: 1,
        max: 2160,
        change: (windowHours) => update({ windowHours }),
      }),
      Numeric(h, {
        label: "Minimum per arm",
        value: exp.minPerArm,
        min: 1,
        change: (minPerArm) => update({ minPerArm }),
      }),
    ),
    h.label(
      "Inference method",
      h.select
        .attr("aria-label", "Inference method")
        .value(exp.inference ?? "sequential")
        .on(
          "change",
          handle((e) => update({ inference: e.value as Experiment["inference"] })),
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
    MetricFields(h, { catalog, metric: exp.primary, update: (primary) => update({ primary }) }),
    guards.map((metric, i) =>
      h.div
        .class("inline bottom")
        .key(String(i))
        .children(
          MetricFields(h, {
            catalog,
            guard: true,
            metric,
            update: (m) => update({ guardrails: guards.with(i, m) }),
          }),
          h.button
            .attr("aria-label", "Remove guardrail")
            .class("icon ghost")
            .on(
              "click",
              handle(() => update({ guardrails: guards.filter((g) => g !== metric) })),
            )
            .children(Trash2(h)),
        ),
    ),
    h.small(
      "Binary thresholds use percentage points. Numeric thresholds use the same units as event values. Copied metrics can be adjusted independently.",
    ),
    h.button
      .class("start")
      .on(
        "click",
        handle(() => update({ guardrails: [...guards, emptyMetric()] })),
      )
      .children(Plus(h), "Add guardrail"),
    secondary.map((metric, i) =>
      h.div
        .class("inline bottom")
        .key(String(i))
        .children(
          MetricFields(h, {
            catalog,
            secondary: true,
            metric,
            update: (m) => update({ secondary: secondary.with(i, m) }),
          }),
          h.button
            .attr("aria-label", "Remove secondary metric")
            .class("icon ghost")
            .on(
              "click",
              handle(() => update({ secondary: secondary.filter((g) => g !== metric) })),
            )
            .children(Trash2(h)),
        ),
    ),
    h.button
      .class("start")
      .on(
        "click",
        handle(() => update({ secondary: [...secondary, { ...emptyMetric(), threshold: 0 }] })),
      )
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
                .on(
                  "change",
                  handle((e) =>
                    update({
                      measurement: {
                        ...measurement,
                        outcomes: { ...measurement.outcomes, [metric.key]: e.value },
                      },
                    }),
                  ),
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
        change: () => update({ layer: exp.layer ? undefined : { key: "", start: 0, end: 10000 } }),
      }),
    ),
    exp.layer &&
      h.div.class("triple").children(
        h.label(
          "Layer key",
          h.input.value(exp.layer.key).on(
            "input",
            handle((e) => update({ layer: { ...exp.layer!, key: e.value } })),
          ),
        ),
        Numeric(h, {
          label: "Start (%)",
          scale: 100,
          min: 0,
          max: 100,
          value: exp.layer.start,
          change: (start) => update({ layer: { ...exp.layer!, start } }),
        }),
        Numeric(h, {
          label: "End (%)",
          scale: 100,
          min: 0,
          max: 100,
          value: exp.layer.end,
          change: (end) => update({ layer: { ...exp.layer!, end } }),
        }),
      ),
  )
}

export const FlagEditor = screen(
  "FlagEditor",
  ({
    flag,
  }: {
    flag: Flag
    original?: string
    config: Config
    close: () => void
    update: (config: Config) => void
  }) => ({ form: toForm(flag), tab: "Settings", selected: "", raw: "", error: "" }),
  (ui, { original, config, close, update }) => {
    const [form, setForm] = ui.bind("form")
    const [tab, setTab] = ui.bind("tab")
    const [selected, setSelected] = ui.bind("selected")
    const [raw, setRaw] = ui.bind("raw")
    const [error, setError] = ui.bind("error")
    const patch = (p: Partial<Form>) => setForm({ ...form, ...p })
    const variants = form.variants
    const subject = form.experiment ? "experiment" : "flag"
    function checked(next?: Flag): Config {
      const flags = config.flags.flatMap((f) => (f.key === original ? (next ? [next] : []) : [f]))
      if (!original && next) flags.push(next)
      return validateConfig({ ...config, flags })
    }
    function attempt(action: () => void) {
      setError("")
      try {
        action()
      } catch (err) {
        setError(errorText(err))
      }
    }
    function switchTab(next: string) {
      if (next === tab) return
      attempt(() => {
        if (next === "JSON") setRaw(pretty(toFlag(form)))
        if (tab === "JSON") {
          const parsed: Flag = JSON.parse(raw)
          if (!parsed) throw new Error("Enter a flag object.")
          checked(parsed)
          setForm(toForm(parsed))
        }
        setTab(next)
      })
    }
    function remove(variant: DraftVariant) {
      const next = removeVariant(variants, form.rules, variant)
      if (form.experiment?.control === variant.id)
        throw new Error("Select another control before removing this variant.")
      if (
        !window.confirm(
          `Remove ${variant.key}? Its traffic will be shared equally among the remaining variants.`,
        )
      )
        return
      patch({ ...next, fallback: form.fallback === variant.id ? next.variants[0].id : form.fallback })
    }
    function startExperiment() {
      if (variants.length < 2 || variants.some((v) => !(v.weight > 0)))
        throw new Error(
          "In Settings, give at least two variants traffic. Every variant needs a positive weight.",
        )
      if (form.rules.some((r) => r.bucketBy))
        throw new Error(
          "In Targeting, remove property bucketing from each rule. Experiments require a shared subject or group ID.",
        )
      if (form.rules.some((r) => r.weights || r.variant))
        throw new Error(
          "In Targeting, set Serve to Weighted split for every rule. Experiments require one shared split.",
        )
      setSelected("")
      patch({ experiment: experimentDefaults(form.fallback) })
    }
    function endExperiment() {
      const chosen = variants.find((v) => v.id === selected)
      if (!chosen) throw new Error("Select a variant to serve.")
      if (
        !window.confirm(
          `Serve ${chosen.key} to all matching traffic after publication? This ends enrollment and removes any layer restriction. The fallback stays unchanged.`,
        )
      )
        return
      patch({
        experiment: undefined,
        variants: variants.map((v) => ({ ...v, weight: v === chosen ? 10000 : 0 })),
      })
      setSelected("")
      setTab("Settings")
    }
    return (h) => {
      return Modal(h, {
        title: original ? `Edit ${subject}` : `New ${subject}`,
        label: original,
        close,
        wide: true,
        children: group(
          h.div.class("tabs").children(
            ["Settings", "Targeting", "Experiment", "JSON"].map((name) =>
              h.button
                .attr("aria-pressed", tab === name ? "true" : "false")
                .on(
                  "click",
                  handle(() => switchTab(name)),
                )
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
                        .on(
                          "input",
                          handle((e) => patch({ key: e.value })),
                        ),
                    ),
                    h.div.class("inline status").children(
                      Toggle(h, {
                        on: form.enabled,
                        label: "Enabled",
                        change: () => patch({ enabled: !form.enabled }),
                      }),
                      form.enabled ? "Enabled" : "Disabled",
                    ),
                  ),
                  h.label(
                    "Description",
                    h.input
                      .value(form.description ?? "")
                      .attr("placeholder", "What does this flag control?")
                      .on(
                        "input",
                        handle((e) => patch({ description: e.value })),
                      ),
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
                      change: () => patch({ browser: form.browser ? undefined : true }),
                    }),
                  ),
                  VariantGrid(h, {
                    existing: Boolean(original),
                    flagKey: form.key,
                    variables: form.variables,
                    variants,
                    reserved: config.flags
                      .filter((f) => f.key !== original)
                      .flatMap((f) => f.variables?.map((v) => v.key) ?? []),
                    experiment: Boolean(form.experiment),
                    change: patch,
                    add: (copy) => patch(addVariant(variants, form.rules, form.variables, copy)),
                    remove,
                    attempt,
                  }),
                  VariantSelect(h, {
                    label: "Fallback when disabled or unmatched",
                    value: form.fallback,
                    variants,
                    change: (fallback) => patch({ fallback }),
                  }),
                  h.p(
                    "Use Targeting to set rollout and audiences. The default rule sends everyone through the variant split.",
                  ),
                ),
              tab === "Targeting" && Targeting(h, { form, config, update: patch }),
              tab === "Experiment" &&
                (form.experiment
                  ? group(
                      ExperimentFields(h, {
                        config,
                        experiment: form.experiment,
                        variants,
                        update: (p) => patch({ experiment: { ...form.experiment!, ...p } }),
                      }),
                      h.section.class("card stack pad").children(
                        h.h3("End experiment"),
                        h.p(
                          "Keep all values and targeting rules. After publication one variant gets all matching traffic, including units outside the experiment layer. Past results remain available by experiment ID.",
                        ),
                        h.label(
                          "Variant to keep",
                          h.select
                            .value(selected)
                            .on(
                              "change",
                              handle((e) => setSelected(e.value)),
                            )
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
                          .on(
                            "click",
                            handle(() => attempt(endExperiment)),
                          )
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
                        .on(
                          "click",
                          handle(() => attempt(startExperiment)),
                        )
                        .children(FlaskConical(h), "Set up experiment"),
                    ]),
              tab === "JSON" &&
                h.textarea
                  .attr("rows", "20")
                  .attr("aria-label", "Flag JSON")
                  .attr("spellcheck", "false")
                  .value(raw)
                  .on(
                    "input",
                    handle((e) => setRaw(e.value)),
                  ),
            ),
          h.footer(
            error && Alert(h, { children: error }),
            original &&
              h.button
                .class("danger")
                .on(
                  "click",
                  handle(() => {
                    if (window.confirm(`Remove flag ${original} from the draft?`))
                      attempt(() => update(checked()))
                  }),
                )
                .children(Trash2(h), "Delete"),
            h.button.on("click", handle(close)).children("Cancel"),
            h.button
              .class("primary")
              .on(
                "click",
                handle(() =>
                  attempt(() => {
                    const next = tab === "JSON" ? JSON.parse(raw) : toFlag(form)
                    if (!next) throw new Error("Enter a flag object.")
                    if (tab !== "JSON" && !next.key.trim()) {
                      setTab("Settings")
                      throw new Error("Choose a flag key.")
                    }
                    if (
                      tab !== "JSON" &&
                      next.experiment &&
                      (!next.experiment.id || !next.experiment.primary.key)
                    ) {
                      setTab("Experiment")
                      throw new Error("Set an experiment ID and primary event.")
                    }
                    update(checked(next))
                  }),
                ),
              )
              .children("Save draft"),
          ),
        ),
      })
    }
  },
)
