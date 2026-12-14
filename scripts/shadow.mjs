// Read-only event-time reconstruction. Never run today's assignment engine
// against historical users or export their identifiers, profiles or event data.
import { readFileSync } from "node:fs"
import { parseArgs, isDeepStrictEqual } from "node:util"
import { bindings, isNumeric, matches, metricsFor } from "../apps/flags/src/core/measurement.ts"
import { analyze } from "../apps/flags/src/core/stats.ts"
import { validateConfig } from "../apps/flags/src/core/validation.ts"

const pilot = new URL("../apps/flags/examples/share.json", import.meta.url)
const isObject = (v) => v && typeof v === "object" && !Array.isArray(v)
const text = (v) => typeof v === "string" && v.trim() !== ""
const time = (v) => Number.isSafeInteger(v) && v >= 0 && v <= 253402300799999
const check = (ok, message) => {
  if (!ok) throw new Error(message)
}

function properties(row) {
  const props = typeof row.properties_json === "string" ? JSON.parse(row.properties_json) : row.properties
  check(isObject(props), "Expected event properties")
  return props
}

function verifiedVariant(props, key) {
  const flags = props.$waystone_flags
  const version = props.$waystone_version
  if (
    Object.hasOwn(props, "$waystone_version") &&
    Number.isSafeInteger(version) &&
    version > 0 &&
    Object.hasOwn(props, "$waystone_flags") &&
    isObject(flags) &&
    Object.hasOwn(flags, key)
  )
    return flags[key]
}

function scopedEvents(events, project, cutoff, diagnostics) {
  const unique = new Map()
  for (const row of events) {
    check(isObject(row) && row.project_id === project, "Every event must be scoped to the requested project")
    check(text(row.uuid) && text(row.event) && time(row.occurred_at_ms), "Invalid resolved event")
    const source = row.source ?? "public"
    check(["browser", "server", "public", "signed"].includes(source), "Unknown event source")
    const key = JSON.stringify([source, row.uuid])
    const prior = unique.get(key)
    if (prior) {
      diagnostics.duplicates++
      // Resolved exports should already be unique. If files overlap, the
      // lowest journal version wins. Otherwise retain the first physical row.
      if (!(Number.isSafeInteger(row.ingest_version) && row.ingest_version < prior.ingest_version)) continue
    }
    unique.set(key, row)
  }
  // Filter dates only after selecting the same winning UUID as resolved_events.sql.
  const included = [...unique.values()].filter((row) => row.occurred_at_ms <= cutoff)
  diagnostics.afterCutoff = unique.size - included.length
  return included.sort(
    (a, b) => a.occurred_at_ms - b.occurred_at_ms || (a.ingest_version ?? 0) - (b.ingest_version ?? 0),
  )
}

function observe(cell, metric, rule, properties, uuid, diagnostics) {
  if (!isNumeric(metric)) {
    cell.converted = true
    return
  }
  const id = rule.idProperty ? properties[rule.idProperty] : uuid
  const value = properties[rule.valueProperty]
  if (!text(id) || id.length > 256 || !Number.isFinite(value) || Math.abs(value) > 1e12) {
    diagnostics.invalidNumeric++
    return
  }
  if (cell.ids.has(id)) {
    diagnostics.duplicateNumeric++
    return
  }
  cell.ids.add(id)
  cell.sum += value
}

function contribution(metric, cell) {
  if (!isNumeric(metric)) return { conversions: Number(cell.converted) }
  const events = cell.ids.size
  const raw = metric.aggregation === "average" && events ? cell.sum / events : cell.sum
  const sum = Math.min(metric.max, Math.max(metric.min ?? 0, raw))
  return { sum, events, clipped: Number(sum !== raw) }
}

function compare(native, experiment, pending, report) {
  const expected = native.report ?? native
  const message = "Native report does not match this study or report shape"
  if (native.experiment !== undefined) check(isDeepStrictEqual(native.experiment, experiment), message)
  check(
    expected?.control === report.control &&
      Array.isArray(expected.arms) &&
      expected.arms.length === report.arms.length,
    message,
  )
  const differences = []
  function compareField(scope, field, actual, reference) {
    check(
      field === "sum" ? Number.isFinite(reference) : Number.isSafeInteger(reference) && reference >= 0,
      message,
    )
    const delta = actual - reference
    if (field === "sum" && Math.abs(delta) <= 1e-12 * Math.max(1, Math.abs(actual), Math.abs(reference)))
      return
    if (delta !== 0) differences.push({ ...scope, field, shadow: actual, native: reference, delta })
  }
  compareField({}, "total", report.total, expected.total)
  if (native.pending !== undefined) compareField({}, "pending", pending, native.pending)
  if (report.activations) {
    for (const actual of report.activations) {
      const ref = expected.activations?.find((a) => a.variant === actual.variant)
      check(ref, message)
      for (const field of ["exposed", "activated", "waiting", "expired"])
        compareField({ variant: actual.variant }, field, actual[field], ref[field])
    }
  }
  for (const arm of report.arms) {
    const ref = expected.arms.find((a) => a.variant === arm.variant)
    check(Array.isArray(ref?.metrics) && ref.metrics.length === arm.metrics.length, message)
    compareField({ variant: arm.variant }, "n", arm.n, ref.n)
    for (const m of arm.metrics) {
      const count = ref.metrics.find((v) => v.metric === m.metric)
      check(count, message)
      for (const field of "sum" in m ? ["sum", "events", "clipped"] : ["conversions"]) {
        compareField({ variant: arm.variant, metric: m.metric }, field, m[field], count[field])
      }
    }
  }
  return { countsMatch: !differences.length, comparedPending: native.pending !== undefined, differences }
}

export function reduceShadow({
  design,
  experiment = "share-v1",
  project,
  events,
  cutoff,
  variantProperty,
  verified = false,
  native,
  units = false,
}) {
  check(text(project) && time(cutoff), "A project and explicit cutoff are required")
  check(
    typeof verified === "boolean" && (!verified || variantProperty === undefined),
    "--verified and --variant-property are mutually exclusive",
  )
  const config = validateConfig(design)
  const flag = config.flags.find((f) => f.experiment?.id === experiment)
  check(flag?.experiment.measurement, "Choose an experiment with event measurement")
  const study = flag.experiment
  const { exposure, activation, outcomes } = bindings(study, config.events)
  const metrics = metricsFor(study)
  const assignment = variantProperty ?? "$feature/" + flag.key
  check(text(assignment), "Missing variant property")
  const variants = new Set(flag.variants.map((v) => v.key))
  const windowMs = study.windowHours * 3600000
  const lagMs = (study.measurement.latenessMinutes ?? 0) * 60000
  const diagnostics = {
    ...(verified ? { excludedSource: 0 } : {}),
    duplicates: 0,
    afterCutoff: 0,
    missingUnit: 0,
    missingAssignment: 0,
    unknownAssignment: 0,
    conflictingUnits: 0,
    repeatExposures: 0,
    unenrolledOutcomes: 0,
    outsideWindow: 0,
    invalidNumeric: 0,
    duplicateNumeric: 0,
  }
  const ordered = scopedEvents(events, project, cutoff, diagnostics)
  const enrolled = new Map()
  const eligibleEvents = new Set([exposure.event, ...outcomes.map((r) => r.event)])
  if (activation) eligibleEvents.add(activation.event)
  // Collect exposures first so input order cannot hide a second arm or a
  // same-millisecond outcome. Conflicted units are excluded in their entirety.
  const candidates = []
  const triggers = []
  for (const row of ordered) {
    if (!eligibleEvents.has(row.event)) continue
    // Outcomes need integrated provenance too, but need not render a flag.
    if (verified && row.source !== "server" && row.source !== "browser") {
      diagnostics.excludedSource++
      continue
    }
    const props = properties(row)
    const match = (rule) => matches(rule, row.event, props, row.source ?? "public")
    const seen = match(exposure)
    const trigger = activation && match(activation)
    if (!seen && !trigger && !outcomes.some(match)) continue
    const unit = flag.group
      ? verified
        ? props.$waystone_units?.[study.id]
        : props.$groups?.[flag.group]
      : row.distinct_id
    if (!text(unit)) {
      diagnostics.missingUnit++
      continue
    }
    const at = row.occurred_at_ms
    if (trigger) {
      triggers.push({ unit, at })
      continue
    }
    if (!seen) {
      candidates.push({ unit, row, props })
      continue
    }
    const variant = verified
      ? verifiedVariant(props, flag.key)
      : Object.hasOwn(props, assignment)
        ? props[assignment]
        : undefined
    if (variant == null || variant === "") {
      diagnostics.missingAssignment++
      continue
    }
    if (!variants.has(variant)) {
      diagnostics.unknownAssignment++
      continue
    }
    const current = enrolled.get(unit)
    if (!current)
      enrolled.set(unit, {
        variant,
        at,
        end: at + windowMs,
        conflict: false,
        cells: metrics.map((m) => (isNumeric(m) ? { ids: new Set(), sum: 0 } : { converted: false })),
      })
    else if (current.variant !== variant) current.conflict = true
    else diagnostics.repeatExposures++
  }
  // Event-time reconstruction. A trigger received after its conversion can
  // reveal a difference against the live, receipt-ordered attribution path.
  for (const { unit, at } of triggers) {
    const p = enrolled.get(unit)
    if (!p || p.activated || at < p.at || at >= p.end) continue
    p.activated = true
    p.at = at
    p.end = at + windowMs
  }
  for (const { unit, row, props } of candidates) {
    const participant = enrolled.get(unit)
    if (!participant || (activation && !participant.activated)) {
      diagnostics.unenrolledOutcomes++
      continue
    }
    if (participant.conflict) continue
    if (row.occurred_at_ms < participant.at || row.occurred_at_ms >= participant.end) {
      diagnostics.outsideWindow++
      continue
    }
    outcomes.forEach((rule, i) => {
      if (matches(rule, row.event, props, row.source ?? "public"))
        observe(
          participant.cells[i],
          metrics[i],
          rule,
          props,
          (row.source ?? "public") + ":" + row.uuid,
          diagnostics,
        )
    })
  }
  const totals = new Map(
    flag.variants.map(({ key }) => [
      key,
      metrics.map((m) => ({
        variant: key,
        metric: m.key,
        n: 0,
        ...(isNumeric(m) ? { sum: 0, events: 0, clipped: 0 } : { conversions: 0 }),
      })),
    ]),
  )
  const contributions = []
  let pending = 0
  const activations = flag.variants.map(({ key }) => ({
    variant: key,
    exposed: 0,
    activated: 0,
    expired: 0,
    waiting: 0,
  }))
  for (const p of enrolled.values()) {
    if (p.conflict) {
      diagnostics.conflictingUnits++
      continue
    }
    if (activation) {
      const tally = activations.find((a) => a.variant === p.variant)
      tally.exposed++
      if (p.activated) tally.activated++
      else if (p.end + lagMs > cutoff) tally.waiting++
      else {
        tally.expired++
        continue
      }
    }
    if (p.end + lagMs > cutoff) {
      pending++
      continue
    }
    const values = metrics.map((m, i) => {
      const value = contribution(m, p.cells[i])
      const target = totals.get(p.variant)[i]
      target.n++
      for (const [key, n] of Object.entries(value)) target[key] += n
      return { metric: m.key, ...value }
    })
    if (units) contributions.push({ variant: p.variant, metrics: values })
  }
  const report = analyze(study, flag.variants, [...totals.values()].flat())
  if (activation) report.activations = activations
  return {
    mode: "historical-shadow",
    verified,
    flag: flag.key,
    experiment: study.id,
    cutoff: new Date(cutoff).toISOString(),
    diagnostics,
    pending,
    report,
    ...(units
      ? { contributions: contributions.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) }
      : {}),
    ...(native !== undefined ? { comparison: compare(native, study, pending, report) } : {}),
  }
}

const usage =
  "node scripts/shadow.mjs --events FILE --project ID --cutoff ISO_UTC [--design FILE] [--experiment ID] [--verified | --variant-property KEY] [--native FILE] [--units]"
if (import.meta.main) {
  try {
    const { values } = parseArgs({
      options: {
        events: { type: "string" },
        project: { type: "string" },
        cutoff: { type: "string" },
        design: { type: "string" },
        experiment: { type: "string" },
        "variant-property": { type: "string" },
        verified: { type: "boolean" },
        native: { type: "string" },
        units: { type: "boolean" },
        help: { type: "boolean" },
      },
    })
    if (values.help) console.log(usage)
    else {
      check(
        values.events &&
          values.project &&
          /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(values.cutoff) &&
          new Date(values.cutoff).toISOString().slice(0, 19) === values.cutoff.slice(0, 19),
        "Missing arguments",
      )
      const input = readFileSync(values.events, "utf8").trim()
      const events = input.startsWith("[")
        ? JSON.parse(input)
        : input
            .split(/\r?\n/)
            .filter((s) => s.trim())
            .map((s) => JSON.parse(s))
      const result = reduceShadow({
        ...values,
        events,
        cutoff: Date.parse(values.cutoff),
        variantProperty: values["variant-property"],
        design: JSON.parse(readFileSync(values.design ?? pilot, "utf8")),
        native: values.native ? JSON.parse(readFileSync(values.native, "utf8")) : undefined,
      })
      console.log(JSON.stringify(result, null, 2))
    }
  } catch {
    // Parser and filesystem exceptions can contain private data and paths.
    console.error(
      "Shadow comparison failed. Check input format, project, study, cutoff and native report.\n" + usage,
    )
    process.exitCode = 1
  }
}
