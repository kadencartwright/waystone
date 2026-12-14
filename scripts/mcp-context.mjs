import { isDeepStrictEqual } from "node:util"
import { z } from "zod"

const key = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/)
const name = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/)
const count = z.int().nonnegative()
const version = z.int().positive()
const offset = count.optional()
const bytes = (data) => Buffer.byteLength(JSON.stringify(data))

// Omit whole records when paging. A partial experiment arm can hide a
// guardrail, so page by arm and repeat the design and denominator on each page.
function page(base, field, items, start = 0, limit = 50) {
  const result = {
    ...base,
    [field]: [],
    totalItems: items.length,
    nextOffset: null,
  }
  for (const item of items.slice(start, start + limit)) {
    result[field].push(item)
    if (bytes(result) > 28 * 1024) {
      result[field].pop()
      if (!result[field].length) throw Error()
      break
    }
  }
  const next = start + result[field].length
  if (next < items.length) result.nextOffset = next
  return result
}

const definition = z.object({ key: name, revision: version })
const metricDesign = z.object({
  key,
  direction: z.enum(["increase", "decrease"]),
  threshold: z.number(),
  definition: definition.optional(),
  aggregation: z.enum(["binary", "sum", "average"]).default("binary"),
  min: z.number().optional(),
  max: z.number().optional(),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .optional(),
})
const estimate = z.object({
  metric: key,
  lower: z.number(),
  upper: z.number(),
  delta: z.number().nullable(),
  deltaLower: z.number(),
  deltaUpper: z.number(),
  posteriorMean: z.number().optional(),
  probabilityBetter: z.number().optional(),
  conversions: count.optional(),
  rate: z.number().nullable().optional(),
  mean: z.number().nullable().optional(),
  sum: z.number().optional(),
  events: count.optional(),
  clipped: count.optional(),
})
const arm = z.object({
  variant: key,
  n: count,
  expected: z.number(),
  decision: z.enum(["control", "collect", "ship", "reject", "invalid"]),
  metrics: z.array(estimate),
})
const activation = z.object({
  variant: key,
  exposed: count,
  activated: count,
  waiting: count,
  expired: count,
})

async function experimentGet({ id, offset }, ctx) {
  const { experiment: e, pending, report: r } = await ctx.get("experiments/" + id)
  if (e.id !== id) throw Error()
  // The experiment report is authoritative. Current config only says whether
  // this locked design is still attached to a flag in the latest release.
  const current = await ctx.get("config")
  const flag = current.config.flags.find((f) => f.experiment?.id === id)
  const base = {
    id,
    currentRelease: {
      version: count.parse(current.version),
      attached: !!flag,
      enabled: flag ? z.boolean().parse(flag.enabled) : null,
    },
    windowHours: version.parse(e.windowHours),
    minPerArm: version.parse(e.minPerArm),
    clockStartsAt: e.measurement?.activation ? "activation" : "exposure",
    latenessMinutes: count.parse(e.measurement?.latenessMinutes ?? 0),
    primary: metricDesign.parse(e.primary),
    guardrails: z.array(metricDesign).parse(e.guardrails ?? []),
    secondary: z.array(metricDesign).parse(e.secondary ?? []),
    pending: count.parse(pending),
    mature: count.parse(r.total),
    inference: z.enum(["sequential", "bayesian"]).parse(r.inference),
    control: key.parse(r.control),
    alpha: z.number().parse(r.alpha),
    srm: z.object({ pValue: z.number(), mismatch: z.boolean() }).parse(r.srm),
  }
  const activations = z.array(activation).parse(r.activations ?? [])
  const arms = z
    .array(arm)
    .parse(r.arms)
    .map((a) => ({
      ...a,
      activation: activations.find((x) => x.variant === a.variant),
    }))
  return page(base, "arms", arms, offset)
}

async function flagHistory({ key: flagKey, beforeVersion, limit = 5 }, ctx) {
  const { history } = await ctx.get("history")
  const entries = z
    .array(z.object({ version, createdAt: z.iso.datetime() }))
    .parse(history)
    .filter((row) => beforeVersion === undefined || row.version < beforeVersion)
  const releases = entries.slice(0, limit)
  if (!releases.length || releases.some((r, i) => i && r.version !== releases[i - 1].version - 1))
    throw Error()
  const oldest = releases.at(-1).version
  // Fetch one predecessor to avoid treating the oldest inspected snapshot
  // as a creation. At most two config snapshots are in flight together.
  const versions = releases.map((row) => row.version)
  if (oldest > 1) versions.push(oldest - 1)
  const snapshots = []
  for (let i = 0; i < versions.length; i += 2) {
    const pair = await Promise.all(
      versions.slice(i, i + 2).map(async (v) => {
        const snapshot = await ctx.get("history/" + v)
        if (snapshot.version !== v) throw Error()
        return snapshot.config.flags.find((f) => f.key === flagKey)
      }),
    )
    snapshots.push(...pair)
  }
  const changes = []
  for (const [index, release] of releases.entries()) {
    const now = snapshots[index],
      previous = snapshots[index + 1]
    if (isDeepStrictEqual(now, previous)) continue
    const change = !now
      ? "removed"
      : !previous
        ? "created"
        : now.enabled !== previous.enabled
          ? now.enabled
            ? "enabled"
            : "disabled"
          : "modified"
    changes.push({
      ...release,
      change,
      enabled: now ? z.boolean().parse(now.enabled) : null,
    })
  }
  return {
    key: flagKey,
    newestVersion: releases[0].version,
    oldestVersion: oldest,
    changes,
    nextBeforeVersion: entries.length > limit ? oldest : null,
    earlierHistoryUnavailable: entries.length <= limit && oldest > 1,
  }
}

async function metricGet({ key: metricKey, revision, offset }, ctx) {
  const catalog = await ctx.catalog()
  const metric = catalog.metrics.find((m) => m.key === metricKey && m.revision === revision)
  if (!metric) throw Error()
  const countName = "metric_" + metricKey
  const cohort = "members_" + metricKey + "@" + revision
  const kind = z.enum(["people", "sql"]).parse(metric.kind)
  const uses = []
  const visuals = new Set(catalog.queries.filter((q) => q.insight).map((q) => q.name + "@" + q.version))
  for (const board of catalog.dashboards) {
    if (!ctx.allowBoard(board.name) || board.archived || board.tiles.some((tile) => tile.environment))
      continue
    for (const [index, tile] of board.tiles.entries()) {
      if (tile.kind && tile.kind !== "query") continue
      const bound = tile.filters?.cohort ?? (tile.ignoreFilters ? undefined : board.filters?.cohort)
      const direct = tile.name === countName && tile.version === revision
      const applied = bound === cohort && visuals.has(tile.name + "@" + tile.version)
      if (!direct && !applied) continue
      uses.push({
        dashboard: name.parse(board.name),
        version: version.parse(board.version),
        index,
        count: direct,
        cohort: applied,
      })
    }
  }
  const release = await ctx.get("config")
  for (const { experiment: e } of release.config.flags) {
    if (!e) continue
    for (const [role, metrics] of [
      ["primary", [e.primary]],
      ["guardrail", e.guardrails ?? []],
      ["secondary", e.secondary ?? []],
    ]) {
      if (metrics.some((m) => m.definition?.key === metricKey && m.definition.revision === revision))
        uses.push({ experiment: key.parse(e.id), role })
    }
  }
  const base = {
    key: metricKey,
    revision,
    kind,
    unit: "unique_people",
    createdAt: count.parse(metric.createdAt),
    countQuery: { name: countName, version: revision },
    windowHours: kind === "people" ? version.parse(metric.windowHours) : null,
    source:
      kind === "people"
        ? z.enum(["either", "browser", "server"]).parse(metric.rule.source)
        : metric.report
          ? "basin"
          : "local",
    filtered: kind === "people" ? Object.keys(metric.rule.where ?? {}).length > 0 : null,
    eligibleForExperimentCredit: kind === "people",
    currentRelease: count.parse(release.version),
  }
  return page(base, "uses", uses, offset)
}

const tableKind = z.enum(["events", "import", "source", "model"])
const sourceKind = z.enum(["json", "csv", "lake-events", "lake-identities", "lake-facts", "iceberg"])
const lakeKind = z.enum(["cursor", "r2", "model", "listener"])
const lakeState = z.enum(["ready", "pending", "staging", "verifying", "failed", "stale"])

async function warehouseStatus({ name: requested, offset, limit = 25 }, ctx) {
  const catalog = await ctx.catalog()
  const now = Date.now()
  const tables = new Map(catalog.tables.map((t) => [t.name, t]))
  const sources = new Map(catalog.sources.map((s) => [s.name, s]))
  const rows = []
  for (const id of new Set([...tables.keys(), ...sources.keys()])) {
    if (requested && requested !== id) continue
    const t = tables.get(id),
      s = sources.get(id)
    const updatedAt = count.parse(t?.updatedAt ?? 0) || null
    const everyMinutes = version.nullish().parse(s?.everyMinutes ?? t?.everyMinutes) ?? null
    const pins = Object.entries(t?.pins ?? {})
    rows.push({
      name: name.parse(id),
      engine: "local",
      kind: tableKind.parse(t?.kind ?? "source"),
      source: s ? sourceKind.parse(s.kind) : null,
      version: version.nullish().parse(t?.version) ?? null,
      rows: count.nullish().parse(t?.rows) ?? null,
      updatedAt,
      ageMs: updatedAt ? Math.max(0, now - updatedAt) : null,
      dataAt: count.parse(t?.dataAt ?? 0) || null,
      everyMinutes,
      failed: !!(t?.error || s?.error),
      overdue: everyMinutes && updatedAt ? now - updatedAt > (everyMinutes + 2) * 60000 : null,
      upstreamModels: pins.slice(0, 12).map(([id, v]) => ({
        name: name.parse(id),
        version: version.parse(v),
      })),
      upstreamClipped: pins.length > 12,
    })
  }
  for (const dataset of catalog.lake ?? []) {
    if (requested && dataset.name !== requested) continue
    const updatedAt = count.parse(dataset.updatedAt ?? 0) || null
    rows.push({
      name: name.parse(dataset.name),
      engine: "iceberg",
      kind: lakeKind.parse(dataset.kind),
      status: lakeState.parse(dataset.status),
      everyMinutes: version.parse(dataset.everyMinutes),
      mode: z.enum(["incremental", "full"]).nullish().parse(dataset.mode) ?? null,
      updatedAt,
      ageMs: updatedAt ? Math.max(0, now - updatedAt) : null,
      rowsPublished: count.nullish().parse(dataset.rowsPublished) ?? null,
      rowsStaged: count.nullish().parse(dataset.rowsStaged) ?? null,
    })
  }
  if (requested && !rows.length) throw Error()
  rows.sort((a, b) => a.name.localeCompare(b.name) || a.engine.localeCompare(b.engine))
  // Catalog timestamps do not establish pending D1 work or billed scans.
  return page({ observedAt: now, projectionLagMs: null, bytesScanned: null }, "datasets", rows, offset, limit)
}

export function contextTools(register) {
  function add(tool, description, shape, handler) {
    const input = z.strictObject(shape)
    register(tool, description, shape, async (args, ctx) => {
      try {
        const data = await handler(input.parse(args), ctx)
        if (bytes(data) >= 32 * 1024) throw Error()
        return data
      } catch {
        throw Error("Requested context is unavailable.")
      }
    })
  }
  add(
    "experiment_get",
    "Read authoritative aggregate outcomes, guardrails and maturity by arm. Current release status is separate from the historical design. Continue with nextOffset.",
    { id: key, offset },
    experimentGet,
  )
  add(
    "flag_history",
    "Inspect direct changes to one flag across recent releases. Use nextBeforeVersion to continue. Segment-only edits are excluded. Timing does not establish causality.",
    {
      key,
      beforeVersion: version.optional(),
      limit: version.max(10).optional(),
    },
    flagHistory,
  )
  add(
    "metric_get",
    "Inspect an exact KPI revision and its count query, approved active dashboard references and current experiment bindings. Continue with nextOffset.",
    { key: name.max(40), revision: version, offset },
    metricGet,
  )
  add(
    "warehouse_status",
    "Read source and model refresh metadata without refreshing. Null telemetry is unknown. Continue with nextOffset.",
    { name: name.optional(), offset, limit: version.max(50).optional() },
    warehouseStatus,
  )
}
