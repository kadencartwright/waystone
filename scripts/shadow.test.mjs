import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { reduceShadow } from "./shadow.mjs"

const design = JSON.parse(readFileSync(new URL("../packages/core/examples/share.json", import.meta.url), "utf8"))
const project = "production"
const zero = Date.parse("2026-11-01T12:00:00Z")
const day = 86400000
const cutoff = zero + day + 1800000
const secret = "someone-private@example.com"
const variation = "$feature/episode-share-unlocks"
const row = (uuid, distinct_id, event, at, properties) => ({
  project_id: project,
  uuid,
  distinct_id,
  person_id: "one-linked-account",
  event,
  source: "browser",
  occurred_at_ms: zero + at,
  properties_json: JSON.stringify({ ...properties, private: secret }),
})
const shown = (uuid, id, arm, at = 0, enabled = true) =>
  row(uuid, id, "Share Access Option Viewed", at, { enabled, [variation]: arm })
const outcome = (uuid, id, status, at = 1) =>
  row(uuid, id, "Episode Access Link Creation Resolved", at, { outcome: status })
const fixture = [
  outcome("converted", secret, "created"),
  shown("view", secret, "test"),
  shown("view", secret, "test"),
  shown("repeat", secret, "test", 2000),
  outcome("again", secret, "created", 2001),
  outcome("early", secret, "failed", -1),
  outcome("close", secret, "failed", day),
  shown("ctrl", "other", "control"),
  outcome("failure", "other", "failed", 0),
  outcome("retry", "other", "cancelled"),
  shown("no-flag", "none", undefined),
  shown("strange", "invalid", true),
  shown("disabled", "disabled", "test", 0, false),
  shown("conflict-1", "conflicted", "test"),
  shown("conflict-2", "conflicted", "control", 1),
  outcome("no-credit", "conflicted", "created", 2),
  outcome("orphan", "none", "created"),
  shown("pending", "waiting", "control", 1),
  outcome("immature", "waiting", "created", 5),
  shown("future", "later", "test", day + 1800001),
]
const run = (extra = {}) => reduceShadow({ design, project, events: fixture, cutoff, ...extra })

test("uses observed assignments without current-person merging, skips conflicted units, respects maturity and the close boundary", () => {
  const result = run({ units: true })
  assert.equal(result.report.total, 2)
  assert.equal(result.pending, 1)
  assert.deepEqual(
    result.report.arms.map((a) => [a.variant, a.n, ...a.metrics.map((m) => m.conversions)]),
    [
      ["control", 1, 0, 1],
      ["test", 1, 1, 0],
    ],
  )
  assert.deepEqual(result.diagnostics, {
    duplicates: 1,
    afterCutoff: 1,
    missingUnit: 0,
    missingAssignment: 1,
    unknownAssignment: 1,
    conflictingUnits: 1,
    repeatExposures: 1,
    unenrolledOutcomes: 1,
    outsideWindow: 2,
    invalidNumeric: 0,
    duplicateNumeric: 0,
  })
  assert.equal(result.contributions.length, 2)
  assert(!JSON.stringify(result).includes(secret))
  assert.equal(run({ cutoff: cutoff - 1 }).report.total, 0)
  assert.deepEqual(run({ events: [...fixture].reverse() }).report, result.report)
  assert.throws(() => run({ project: "different" }), /project/)
  assert.throws(() => run({ cutoff: undefined }), /cutoff/)
})

test("deduplicates against journal order before filtering by event time", () => {
  const events = [
    { ...shown("overlap", "device", "test"), ingest_version: 3 },
    { ...shown("overlap", "device", "control", day + 1800001), ingest_version: 1 },
  ]
  const result = run({ events })
  assert.equal(result.diagnostics.duplicates, 1)
  assert.equal(result.diagnostics.afterCutoff, 1)
  assert.equal(result.report.total, 0)
})

test("respects custom exposure property and original source with namespaced UUIDs", () => {
  const config = structuredClone(design)
  config.events["link-created-v1"].source = "server"
  const events = [
    row("shown", "a", "Share Access Option Viewed", 0, { enabled: true, variant: "control" }),
    outcome("shared", "a", "created"),
  ]
  const options = { events, design: config, variantProperty: "variant" }
  assert.equal(run({ events }).report.total, 0)
  assert.equal(run(options).report.arms[0].metrics[0].conversions, 0)
  events.push({ ...events[1], source: "server" })
  assert.equal(run(options).report.arms[0].metrics[0].conversions, 1)
})

test("reconciles native comparison counts and rejects an incompatible experiment", () => {
  const { pending, report } = run()
  const native = { experiment: design.flags[0].experiment, pending, report }
  assert.equal(run({ native }).comparison.countsMatch, true)
  native.report.arms[1].metrics[0].conversions = 0
  assert.deepEqual(run({ native }).comparison.differences, [
    { variant: "test", metric: "link-created", field: "conversions", native: 0, shadow: 1, delta: 1 },
  ])
  assert.throws(() => run({ native: { ...native, experiment: { id: "wrong-design" } } }), /Native report/)
})

test("verified mode uses only the validated arm, positive version and integrated event provenance", () => {
  const exposure = (id, version, flags = { "episode-share-unlocks": "test" }) =>
    row("shown-" + id, id, "Share Access Option Viewed", 0, {
      enabled: true,
      [variation]: "control",
      variant: "control",
      $waystone_version: version,
      $waystone_flags: flags,
    })
  const events = [
    exposure("one", 3),
    { ...exposure("two", 2, { "episode-share-unlocks": "control" }), source: "server" },
    { ...outcome("valid", "one", "created"), source: "server" },
    { ...outcome("forged", "two", "created"), source: "public" },
    { ...exposure("signed", 1), source: "signed" },
    { ...exposure("legacy", 1), source: undefined },
    exposure("other-flag", 1, { other: "test" }),
    exposure("array", 1, ["test"]),
    exposure("unknown", 1, { "episode-share-unlocks": "unrecognized" }),
    shown("legacy-only", "none", "test"),
    ...[undefined, "1", 0, -1, 1.2, Number.MAX_SAFE_INTEGER + 1].map((v, i) => exposure("bad-" + i, v)),
  ]
  const result = run({ events, verified: true })
  assert.equal(result.verified, true)
  assert.deepEqual(
    result.report.arms.map((a) => [a.variant, a.n, a.metrics[0].conversions]),
    [
      ["control", 1, 0],
      ["test", 1, 1],
    ],
  )
  assert.equal(result.diagnostics.excludedSource, 3)
  assert.equal(result.diagnostics.missingAssignment, 9)
  assert.equal(result.diagnostics.unknownAssignment, 1)
  assert.equal(run({ events: [events[0]] }).report.arms[0].n, 1)
  assert.throws(() => run({ verified: true, variantProperty: "variant" }), /mutually exclusive/)
})

test("deduplicates per-group business IDs, clamps sums and averages per unit and includes zeros", () => {
  const config = structuredClone(design)
  const flag = config.flags[0]
  flag.group = "organization"
  Object.assign(flag.experiment.primary, { aggregation: "sum", max: 30 })
  Object.assign(flag.experiment.guardrails[0], { aggregation: "average", max: 100 })
  for (const key of ["link-created-v1", "creation-failed-v1"])
    Object.assign(config.events[key], { idProperty: "order", valueProperty: "amount" })
  const org = (r, group, order, amount) => ({
    ...r,
    properties_json: JSON.stringify({
      ...JSON.parse(r.properties_json),
      $groups: { organization: group },
      order,
      amount,
    }),
  })
  const events = [
    org(shown("a", "a", "test"), "foo"),
    org(shown("b", "b", "test"), "bar"),
    org(outcome("one", "a", "created"), "foo", "order", 20),
    org(outcome("retry", "other", "created", 2), "foo", "order", 200),
    org(outcome("two", "other", "created", 3), "foo", "other-order", 15),
    org(outcome("unusable", "a", "created"), "foo", "bad", "invalid"),
    org(outcome("m1", "a", "failed"), "foo", "m1", 15),
    org(outcome("m2", "a", "failed"), "foo", "m2", 25),
    outcome("groupless", "a", "created"),
  ]
  const result = run({ events, design: config })
  assert.equal(result.report.total, 2)
  const verified = events.map((row) => {
    const p = JSON.parse(row.properties_json)
    const unit = p.$groups?.organization
    delete p.$groups
    return {
      ...row,
      properties_json: JSON.stringify({
        ...p,
        $waystone_units: { "share-v1": unit },
        $waystone_version: 1,
        $waystone_flags: { "episode-share-unlocks": "test" },
      }),
    }
  })
  assert.deepEqual(run({ events: verified, verified: true, design: config }).report, result.report)
  assert.equal(result.diagnostics.duplicateNumeric, 1)
  assert.equal(result.diagnostics.invalidNumeric, 1)
  assert.equal(result.diagnostics.missingUnit, 1)
  assert.deepEqual(
    result.report.arms[1].metrics.map((m) => [m.sum, m.mean, m.events, m.clipped]),
    [
      [30, 15, 2, 1],
      [20, 10, 2, 0],
    ],
  )
})

test("CLI accepts JSON and JSONL with explicit cutoff, emits aggregate results only and redacts parse errors", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "waystone-shadow-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const events = join(dir, "example.jsonl")
  const cmd = fileURLToPath(new URL("./shadow.mjs", import.meta.url))
  const invoke = (...args) =>
    spawnSync(process.execPath, [cmd, "--events", events, "--project", project, ...args], {
      encoding: "utf8",
    })
  const args = ["--cutoff", new Date(cutoff).toISOString()]
  for (const data of [JSON.stringify(fixture), fixture.map((row) => JSON.stringify(row)).join("\n")]) {
    writeFileSync(events, data)
    const res = invoke(...args)
    assert.equal(res.status, 0, res.stderr)
    assert.deepEqual(JSON.parse(res.stdout), run())
    assert(!res.stdout.includes(secret))
    assert.equal(invoke().status, 1)
    const verified = invoke(...args, "--verified")
    assert.equal(verified.status, 0)
    assert.equal(JSON.parse(verified.stdout).report.total, 0)
    assert.equal(invoke(...args, "--verified", "--variant-property", "variant").status, 1)
  }
  writeFileSync(events, '{"distinct_id":"' + secret)
  const failed = invoke(...args)
  assert.equal(failed.status, 1)
  assert(!failed.stderr.includes(secret))
  assert.equal(failed.stdout, "")
})

test("activation starts a new window and reconciles the same population and secondary conversions", () => {
  const copy = structuredClone(design)
  const study = copy.flags[0].experiment
  study.inference = "bayesian"
  study.secondary = [{ key: "share-opened", direction: "increase", threshold: 0 }]
  study.measurement.activation = "visited"
  copy.events.visited = { event: "Opened section", source: "browser" }
  copy.events.final = { event: "Opened link", source: "browser" }
  study.measurement.outcomes["share-opened"] = "final"
  const events = [
    shown("exposure", "one", "test"),
    shown("other", "two", "control"),
    outcome("before", "one", "failed", 2),
    row("activate", "one", "Opened section", 5, {}),
    row("again", "one", "Opened section", 6, {}),
    row("late", "two", "Opened section", day, {}),
    row("open", "one", "Opened link", 5, {}),
    outcome("after", "one", "created", day + 4),
    outcome("closed", "one", "failed", day + 5),
  ]
  const input = { design: copy, events, cutoff: cutoff + 5 }
  const native = { ...run(input), experiment: study }
  assert.equal(native.report.total, 1)
  assert.equal(native.pending, 0)
  assert.equal(native.report.activations[0].expired, 1)
  assert.equal(native.report.activations[1].activated, 1)
  assert.deepEqual(
    native.report.arms[1].metrics.map((m) => m.conversions),
    [1, 0, 1],
  )
  assert.equal(run({ ...input, native }).comparison.countsMatch, true)
  assert.equal(run({ ...input, cutoff: cutoff + 4 }).pending, 1)
  native.report.activations[0].expired = 0
  assert.equal(run({ ...input, native }).comparison.countsMatch, false)
})
