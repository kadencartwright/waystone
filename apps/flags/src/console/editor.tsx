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

function VariantSelect({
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
}) {
  return (
    <label>
      {label}
      <select aria-label={label} value={value ?? ""} onChange={(e) => change(e.target.value)}>
        {weighted && <option value="">Weighted split</option>}
        {weighted && <option value="@custom">Custom split</option>}
        {variants.map((v, i) => (
          <option key={i} value={v.id ?? v.key}>
            {v.name ? `${v.name} (${v.key})` : v.key}
          </option>
        ))}
      </select>
    </label>
  )
}

function Numeric({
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
}) {
  return (
    <label>
      {label}
      <input
        type="number"
        step={scale === 1 ? 1 : "any"}
        min={min}
        max={max}
        value={Number.isFinite(value) ? Number((value / scale).toFixed(10)) : ""}
        onChange={(e) => {
          const n = e.target.valueAsNumber * scale
          change(scale === 100 ? Math.round(n) : n)
        }}
      />
    </label>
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
function Audience({
  when,
  segments,
  flags,
  update,
}: {
  when: FormRule["when"]
  segments: string[]
  flags: Flag[]
  update: (when: FormRule["when"]) => void
}) {
  return (
    <>
      <label>
        Audience
        <select
          value={when.kind}
          onChange={(e) => {
            const kind = e.target.value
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
          }}
        >
          <option value="everyone">Everyone</option>
          <option value="property">Match property</option>
          {segments.length > 0 && <option value="segment">Saved segment</option>}
          {flags.length > 0 && <option value="flag">Flag prerequisite</option>}
          <option value="custom">Custom condition</option>
        </select>
      </label>
      {when.kind === "property" && (
        <div className="triple">
          <label>
            Property path
            <input value={when.path} onChange={(e) => update({ ...when, path: e.target.value })} />
          </label>
          <label>
            Operator
            <select value={when.op} onChange={(e) => update({ ...when, op: e.target.value as Operator })}>
              {operators.map((op) => (
                <option key={op}>{op}</option>
              ))}
            </select>
          </label>
          <label>
            Value (JSON)
            <input value={when.value} onChange={(e) => update({ ...when, value: e.target.value })} />
          </label>
        </div>
      )}
      {when.kind === "segment" && (
        <label>
          Segment
          <select value={when.segment} onChange={(e) => update({ ...when, segment: e.target.value })}>
            {segments.map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </label>
      )}
      {when.kind === "flag" && (
        <div className="columns">
          <label>
            Prerequisite
            <select
              value={when.flag}
              onChange={(e) => {
                const next = flags.find((f) => f.key === e.target.value)!
                update({ ...when, flag: next.key, variant: next.variants[0].key })
              }}
            >
              {flags.map((f) => (
                <option key={f.key}>{f.key}</option>
              ))}
            </select>
          </label>
          <VariantSelect
            label="Must serve"
            variants={flags.find((f) => f.key === when.flag)?.variants ?? []}
            value={when.variant}
            change={(variant) => update({ ...when, variant })}
          />
        </div>
      )}
      {when.kind === "custom" && (
        <label>
          Condition (JSON)
          <textarea
            spellCheck={false}
            rows={6}
            value={when.json}
            onChange={(e) => update({ ...when, json: e.target.value })}
          />
        </label>
      )}
    </>
  )
}

function Timestamp({
  label,
  value,
  change,
}: {
  label: string
  value: string
  change: (iso: string) => void
}) {
  const utc = Number.isFinite(Date.parse(value)) ? new Date(value).toISOString().slice(0, -1) : ""
  return (
    <label>
      {label}
      <input
        type="datetime-local"
        step="any"
        value={utc}
        onChange={(e) => change(e.target.value ? e.target.value + "Z" : "")}
      />
    </label>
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

function ScheduledSteps({
  steps,
  change,
}: {
  steps: NonNullable<Rule["steps"]>
  change: (steps: NonNullable<Rule["steps"]>) => void
}) {
  const last = steps.at(-1)!
  return (
    <>
      <small>
        Before the first step this rule serves 0%. Use increasing UTC times. Each step stays active until the
        next change.
      </small>
      {steps.map((step, j) => (
        <div className="inline bottom" key={j}>
          <div className="columns grow">
            <Timestamp
              label={`Step ${j + 1} starts (UTC)`}
              value={step.at}
              change={(at) => change(steps.with(j, { ...step, at }))}
            />
            <Numeric
              label={`Step ${j + 1} rollout (%)`}
              min={0}
              max={100}
              scale={100}
              value={step.rollout}
              change={(rollout) => change(steps.with(j, { ...step, rollout }))}
            />
          </div>
          <button
            className="icon ghost"
            aria-label={`Remove step ${j + 1}`}
            disabled={steps.length === 1}
            onClick={() => change(steps.filter((_, index) => index !== j))}
          >
            <Trash2 />
          </button>
        </div>
      ))}
      <button
        className="start"
        disabled={steps.length >= 64 || !Number.isFinite(Date.parse(last.at))}
        onClick={() =>
          change([
            ...steps,
            { at: new Date(Date.parse(last.at) + 86400000).toISOString(), rollout: last.rollout },
          ])
        }
      >
        <Plus />
        Add step
      </button>
    </>
  )
}

function Targeting({
  form,
  config,
  update,
}: {
  form: Form
  config: Config
  update: (patch: Partial<Form>) => void
}) {
  const rules = form.rules
  return (
    <>
      <p>The first matching rule that passes rollout wins. All other traffic receives the fallback.</p>
      {!rules.length && <Alert>No rules are defined. Everyone receives the fallback.</Alert>}
      <label>
        Bucket by group (optional)
        <input
          placeholder="Leave blank to use the subject ID"
          value={form.group ?? ""}
          onChange={(e) => update({ group: e.target.value || undefined })}
        />
      </label>
      {rules.map((r, i) => {
        const patch = (p: Partial<FormRule>) => update({ rules: rules.with(i, { ...r, ...p }) })
        return (
          <div className="card stack pad" key={i}>
            <div className="between">
              <h3>Rule {i + 1}</h3>
              <div className="inline">
                {i > 0 && (
                  <button
                    className="icon ghost"
                    title="Move up"
                    aria-label="Move up"
                    onClick={() => update({ rules: rules.with(i - 1, r).with(i, rules[i - 1]) })}
                  >
                    <ArrowUp />
                  </button>
                )}
                <button
                  className="icon ghost"
                  aria-label="Remove rule"
                  onClick={() => update({ rules: rules.filter((v) => v !== r) })}
                >
                  <Trash2 />
                </button>
              </div>
            </div>
            <label>
              Name
              <input value={r.name} onChange={(e) => patch({ name: e.target.value })} />
            </label>
            {rules
              .slice(0, i)
              .some(
                (prev) =>
                  prev.when.kind === "everyone" &&
                  !prev.ramp &&
                  !prev.steps &&
                  !prev.bucketBy &&
                  (prev.rollout ?? 10000) === 10000,
              ) && <Alert>An earlier rule matches everyone. Move this rule up to reach its audience.</Alert>}
            <Audience
              when={r.when}
              flags={config.flags.filter((f) => f.key !== form.key)}
              segments={Object.keys(config.segments)}
              update={(when) => patch({ when })}
            />
            {!form.experiment && (
              <label>
                Bucket by property (optional)
                <input
                  placeholder="attributes.accountId"
                  value={r.bucketBy ?? ""}
                  spellCheck={false}
                  onChange={(e) => patch({ bucketBy: e.target.value || undefined })}
                />
                <small>
                  Override the assignment ID for this rule’s rollout and variant. A missing property skips the
                  rule.
                </small>
              </label>
            )}
            <div className="columns">
              <label>
                Rollout schedule
                <select
                  aria-label="Rollout schedule"
                  value={r.steps ? "steps" : r.ramp ? "ramp" : "fixed"}
                  onChange={(e) => patch(changeSchedule(r, e.target.value))}
                >
                  <option value="fixed">Fixed percentage</option>
                  <option value="ramp">Linear ramp</option>
                  <option value="steps">Scheduled steps</option>
                </select>
              </label>
              {!form.experiment && (
                <VariantSelect
                  label="Serve"
                  variants={form.variants}
                  value={r.weights ? "@custom" : r.variant}
                  weighted
                  change={(variant) =>
                    patch(
                      variant === "@custom"
                        ? { variant: undefined, weights: splitWeights(form.variants) }
                        : { variant: variant || undefined, weights: undefined },
                    )
                  }
                />
              )}
            </div>
            {r.weights && (
              <CustomSplit
                index={i}
                variants={form.variants}
                weights={r.weights}
                change={(weights) => patch({ weights })}
              />
            )}
            {r.steps ? (
              <ScheduledSteps steps={r.steps} change={(steps) => patch({ steps })} />
            ) : r.ramp ? (
              <div className="columns">
                <Timestamp
                  label="Starts (UTC)"
                  value={r.ramp.start}
                  change={(start) => patch({ ramp: { ...r.ramp!, start } })}
                />
                <Timestamp
                  label="Ends (UTC)"
                  value={r.ramp.end}
                  change={(end) => patch({ ramp: { ...r.ramp!, end } })}
                />
                <Numeric
                  label="From (%)"
                  value={r.ramp.from}
                  scale={100}
                  min={0}
                  max={100}
                  change={(from) => patch({ ramp: { ...r.ramp!, from } })}
                />
                <Numeric
                  label="To (%)"
                  value={r.ramp.to}
                  scale={100}
                  min={0}
                  max={100}
                  change={(to) => patch({ ramp: { ...r.ramp!, to } })}
                />
              </div>
            ) : (
              <Numeric
                label="Rollout (%)"
                value={r.rollout ?? 10000}
                scale={100}
                min={0}
                max={100}
                change={(rollout) => patch({ rollout })}
              />
            )}
          </div>
        )
      })}
      <button
        className="start"
        onClick={() =>
          update({ rules: [...rules, { name: `Rule ${rules.length + 1}`, when: { kind: "everyone" } }] })
        }
      >
        <Plus />
        Add rule
      </button>
    </>
  )
}

type CatalogMetric = { source: string; metric: Metric }

function Amount({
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
}) {
  return (
    <label>
      {label}
      <input
        type="number"
        min={min}
        max={max}
        step="any"
        value={Number.isFinite(value) ? value : ""}
        onChange={(e) => change(e.target.valueAsNumber)}
      />
    </label>
  )
}

function MetricFields({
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
}) {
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
  return (
    <div className="card pad stack grow">
      <div className="columns">
        <strong>{role} metric</strong>
        {catalog.length > 0 && (
          <select
            aria-label={`Reuse ${role.toLowerCase()} metric`}
            value=""
            onChange={(e) => {
              if (e.target.value) update({ ...catalog[Number(e.target.value)].metric })
            }}
          >
            <option value="">Copy a metric…</option>
            {catalog.map(({ source, metric: m }, i) => (
              <option key={i} value={i}>
                {m.key} · {m.aggregation ?? "binary"} · {source}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className="columns">
        <label>
          {role} event
          <input
            placeholder={guard ? "payment-failed" : "checkout"}
            value={metric.key}
            onChange={(e) => update({ ...metric, key: e.target.value })}
          />
        </label>
        <label>
          {role} aggregation
          <select
            aria-label={role + " aggregation"}
            value={metric.aggregation ?? "binary"}
            onChange={(e) => changeKind(e.target.value)}
          >
            <option value="binary">Binary conversion</option>
            <option value="sum">Sum per unit (e.g. revenue)</option>
            <option value="average">Average per unit</option>
          </select>
        </label>
        <label>
          Desired direction
          <select
            aria-label="Desired direction"
            value={metric.direction}
            onChange={(e) => update({ ...metric, direction: e.target.value as Metric["direction"] })}
          >
            <option value="increase">Increase</option>
            <option value="decrease">Decrease</option>
          </select>
        </label>
        {secondary ? (
          <small>Reported for context. No impact on recommendations.</small>
        ) : numeric ? (
          <Amount
            label={threshold + " (" + (numeric.currency || "units") + ")"}
            value={metric.threshold}
            min={0}
            max={numeric.max - (numeric.min ?? 0)}
            change={(threshold) => update({ ...metric, threshold })}
          />
        ) : (
          <Numeric
            label={threshold + " (pp)"}
            value={metric.threshold}
            scale={0.01}
            min={0}
            max={100}
            change={(threshold) => update({ ...metric, threshold })}
          />
        )}
      </div>
      {numeric && (
        <>
          <div className="triple">
            <Amount
              label={role + " minimum"}
              value={numeric.min ?? 0}
              min={-1e12}
              max={0}
              change={(min) => update({ ...numeric, min })}
            />
            <Amount
              label={role + " maximum"}
              value={numeric.max}
              min={0}
              max={1e12}
              change={(max) => update({ ...numeric, max })}
            />
            <label>
              Currency (optional)
              <input
                placeholder="USD"
                maxLength={3}
                value={numeric.currency ?? ""}
                onChange={(e) => update({ ...numeric, currency: e.target.value.toUpperCase() || undefined })}
              />
            </label>
          </div>
          <small>
            Each unit contributes its {numeric.aggregation}, clipped to these bounds. Include zero for units
            without events. Send a value and a unique event ID per observation. Currency is a display label
            only.
          </small>
        </>
      )}
    </div>
  )
}

function ExperimentFields({
  config,
  experiment: exp,
  variants,
  update,
}: {
  config: Config
  experiment: Experiment
  variants: Array<Pick<Variant, "key" | "name"> & { id?: string }>
  update: (patch: Partial<Experiment>) => void
}) {
  const guards = exp.guardrails ?? []
  const secondary = exp.secondary ?? []
  const measurement = exp.measurement
  const catalog = config.flags.flatMap(({ experiment: design }) =>
    design ? metricsFor(design).map((metric) => ({ source: design.id, metric })) : [],
  )
  return (
    <>
      <p>
        Published designs are locked to their experiment ID. Give a changed design a new ID to keep its
        results separate.
      </p>
      <div className="columns">
        <label>
          Experiment ID
          <input placeholder="search-v1" value={exp.id} onChange={(e) => update({ id: e.target.value })} />
        </label>
        <VariantSelect
          label="Control"
          variants={variants}
          value={exp.control}
          change={(control) => update({ control })}
        />
        <Numeric
          label="Conversion window (hours)"
          value={exp.windowHours}
          min={1}
          max={2160}
          change={(windowHours) => update({ windowHours })}
        />
        <Numeric
          label="Minimum per arm"
          value={exp.minPerArm}
          min={1}
          change={(minPerArm) => update({ minPerArm })}
        />
      </div>
      <label>
        Inference method
        <select
          aria-label="Inference method"
          value={exp.inference ?? "sequential"}
          onChange={(e) => update({ inference: e.target.value as Experiment["inference"] })}
        >
          <option value="sequential">Sequential confidence intervals</option>
          <option value="bayesian">Bayesian conversion rates</option>
        </select>
        <small>
          {exp.inference === "bayesian"
            ? "Use binary metrics only. Compare conversion rates with uniform priors and credible intervals."
            : "Use binary or bounded numeric metrics. Confidence intervals account for repeated looks."}
        </small>
      </label>
      <h3>Success criteria</h3>
      <MetricFields catalog={catalog} metric={exp.primary} update={(primary) => update({ primary })} />
      {guards.map((metric, i) => (
        <div key={i} className="inline bottom">
          <MetricFields
            catalog={catalog}
            guard
            metric={metric}
            update={(m) => update({ guardrails: guards.with(i, m) })}
          />
          <button
            aria-label="Remove guardrail"
            className="icon ghost"
            onClick={() => update({ guardrails: guards.filter((g) => g !== metric) })}
          >
            <Trash2 />
          </button>
        </div>
      ))}
      <small>
        Binary thresholds use percentage points. Numeric thresholds use the same units as event values. Copied
        metrics can be adjusted independently.
      </small>
      <button className="start" onClick={() => update({ guardrails: [...guards, emptyMetric()] })}>
        <Plus />
        Add guardrail
      </button>
      {secondary.map((metric, i) => (
        <div key={i} className="inline bottom">
          <MetricFields
            catalog={catalog}
            secondary
            metric={metric}
            update={(m) => update({ secondary: secondary.with(i, m) })}
          />
          <button
            aria-label="Remove secondary metric"
            className="icon ghost"
            onClick={() => update({ secondary: secondary.filter((g) => g !== metric) })}
          >
            <Trash2 />
          </button>
        </div>
      ))}
      <button
        className="start"
        onClick={() => update({ secondary: [...secondary, { ...emptyMetric(), threshold: 0 }] })}
      >
        <Plus />
        Add secondary metric
      </button>
      {measurement && (
        <section className="card pad stack">
          <h3>Outcome definitions</h3>
          <small>Add event definitions in the Event catalog before mapping new metrics.</small>
          {metricsFor(exp).map(
            (metric, i) =>
              metric.key && (
                <label key={i}>
                  Outcome for {metric.key}
                  <select
                    value={measurement.outcomes[metric.key] ?? ""}
                    onChange={(e) =>
                      update({
                        measurement: {
                          ...measurement,
                          outcomes: { ...measurement.outcomes, [metric.key]: e.target.value },
                        },
                      })
                    }
                  >
                    <option value="">Choose a definition</option>
                    {Object.entries(config.events ?? {})
                      .filter(
                        ([, rule]) =>
                          !!rule.valueProperty === isNumeric(metric) &&
                          rule.event !== config.events?.[measurement.exposure]?.event &&
                          (!measurement.activation ||
                            rule.event !== config.events?.[measurement.activation]?.event),
                      )
                      .map(([name]) => (
                        <option key={name} value={name}>
                          {name}
                        </option>
                      ))}
                  </select>
                  {metric.definition && (
                    <small>
                      Pinned to {metric.definition.key} v{metric.definition.revision}
                    </small>
                  )}
                </label>
              ),
          )}
        </section>
      )}
      <div className="between">
        <h3>Mutual exclusion layer</h3>
        <Toggle
          label="Use layer"
          on={Boolean(exp.layer)}
          change={() => update({ layer: exp.layer ? undefined : { key: "", start: 0, end: 10000 } })}
        />
      </div>
      {exp.layer && (
        <div className="triple">
          <label>
            Layer key
            <input
              value={exp.layer.key}
              onChange={(e) => update({ layer: { ...exp.layer!, key: e.target.value } })}
            />
          </label>
          <Numeric
            label="Start (%)"
            scale={100}
            min={0}
            max={100}
            value={exp.layer.start}
            change={(start) => update({ layer: { ...exp.layer!, start } })}
          />
          <Numeric
            label="End (%)"
            scale={100}
            min={0}
            max={100}
            value={exp.layer.end}
            change={(end) => update({ layer: { ...exp.layer!, end } })}
          />
        </div>
      )}
    </>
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
  (ui, { flag, original, config, close, update }) => {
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
    return (
      <Modal title={original ? `Edit ${subject}` : `New ${subject}`} label={original} close={close} wide>
        <div className="tabs">
          {["Settings", "Targeting", "Experiment", "JSON"].map((name) => (
            <button key={name} aria-pressed={tab === name} onClick={() => switchTab(name)}>
              {name}
            </button>
          ))}
        </div>
        <div className="modal-body stack" key={tab}>
          {tab === "Settings" && (
            <>
              <div className="inline bottom">
                <label className="grow">
                  Flag key
                  <input
                    value={form.key}
                    placeholder="checkout-redesign"
                    spellCheck={false}
                    onChange={(e) => patch({ key: e.target.value })}
                  />
                </label>
                <div className="inline status">
                  <Toggle
                    on={form.enabled}
                    label="Enabled"
                    change={() => patch({ enabled: !form.enabled })}
                  />
                  {form.enabled ? "Enabled" : "Disabled"}
                </div>
              </div>
              <label>
                Description
                <input
                  value={form.description ?? ""}
                  placeholder="What does this flag control?"
                  onChange={(e) => patch({ description: e.target.value })}
                />
              </label>
              <div className="between">
                <div>
                  <h3>Browser access</h3>
                  <small>
                    Allow this flag’s payload in scoped browser sessions. Keep sensitive values server-only.
                  </small>
                </div>
                <Toggle
                  label="Allow browser access"
                  on={!!form.browser}
                  change={() => patch({ browser: form.browser ? undefined : true })}
                />
              </div>
              <VariantGrid
                existing={Boolean(original)}
                flagKey={form.key}
                variables={form.variables}
                variants={variants}
                reserved={config.flags
                  .filter((f) => f.key !== original)
                  .flatMap((f) => f.variables?.map((v) => v.key) ?? [])}
                experiment={Boolean(form.experiment)}
                change={patch}
                add={(copy) => patch(addVariant(variants, form.rules, form.variables, copy))}
                remove={remove}
                attempt={attempt}
              />
              <VariantSelect
                label="Fallback when disabled or unmatched"
                value={form.fallback}
                variants={variants}
                change={(fallback) => patch({ fallback })}
              />
              <p>
                Use Targeting to set rollout and audiences. The default rule sends everyone through the
                variant split.
              </p>
            </>
          )}
          {tab === "Targeting" && <Targeting {...{ form, config }} update={patch} />}
          {tab === "Experiment" &&
            (form.experiment ? (
              <>
                <ExperimentFields
                  config={config}
                  experiment={form.experiment}
                  variants={variants}
                  update={(p) => patch({ experiment: { ...form.experiment!, ...p } })}
                />
                <section className="card stack pad">
                  <h3>End experiment</h3>
                  <p>
                    Keep all values and targeting rules. After publication one variant gets all matching
                    traffic, including units outside the experiment layer. Past results remain available by
                    experiment ID.
                  </p>
                  <label>
                    Variant to keep
                    <select value={selected} onChange={(e) => setSelected(e.target.value)}>
                      <option value="">Select a variant</option>
                      {variants.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name ?? v.key} {v.name && "(" + v.key + ")"}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button className="start" disabled={!selected} onClick={() => attempt(endExperiment)}>
                    End and serve variant
                  </button>
                </section>
              </>
            ) : (
              <>
                <h3>Test these variants</h3>
                <p>
                  Measure one conversion event and optional guardrails. Each audience uses the same weighted
                  split. Give every variant traffic in Settings and remove forced variants and custom splits
                  in Targeting.
                </p>
                <p>
                  Adding an experiment ID changes assignment buckets. Review the impact in Simulator before
                  publishing.
                </p>
                <button className="start" onClick={() => attempt(startExperiment)}>
                  <FlaskConical />
                  Set up experiment
                </button>
              </>
            ))}
          {tab === "JSON" && (
            <textarea
              rows={20}
              aria-label="Flag JSON"
              spellCheck={false}
              value={raw}
              onChange={(e) => setRaw(e.target.value)}
            />
          )}
        </div>
        <footer>
          {error && <Alert>{error}</Alert>}
          {original && (
            <button
              className="danger"
              onClick={() => {
                if (window.confirm(`Remove flag ${original} from the draft?`))
                  attempt(() => update(checked()))
              }}
            >
              <Trash2 />
              Delete
            </button>
          )}
          <button onClick={close}>Cancel</button>
          <button
            className="primary"
            onClick={() =>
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
              })
            }
          >
            Save draft
          </button>
        </footer>
      </Modal>
    )
  },
)
