import { z } from "zod"
import { chartTypes } from "../apps/flags/src/core/insights.ts"

const name = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/)
const title = z.string().trim().min(1).max(100)
const version = z.int().positive()
const expected = z.int().nonnegative()
const pointValue = z.union([z.boolean(), z.number(), z.string().max(2048)])
const values = z.record(name, pointValue)
const id = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/)
const chart = z.enum(chartTypes)
const format = z.enum(["number", "percent", "duration", "usd"])
const size = z.int().min(1).max(12)
const ref = { name, version }
const page = {
  search: z.string().max(200).optional(),
  offset: z.int().nonnegative().default(0),
  limit: z.int().min(1).max(50).default(20),
}
const dates = {
  days: z.int().min(1).max(90).optional(),
  asOf: z.int().nonnegative().optional(),
  interval: z.enum(["day", "week"]).optional(),
}
const property = z.string().regex(/^[a-zA-Z0-9_$.-]{1,64}$/)
const filter = z.strictObject({ property, value: z.string().max(160) })
const filters = z.strictObject({
  ...dates,
  filters: z.array(filter).max(5).optional(),
  breakdown: property.optional(),
  cohort: z.string().max(64).optional(),
})
const insight = z.strictObject({
  kind: z.enum(["trend", "funnel", "retention", "paths", "stickiness", "lifecycle"]),
  events: z.array(z.string().min(1).max(160)).min(1).max(6),
  ...dates,
  days: z.int().min(1).max(90),
  timezone: z.enum(["UTC", "America/Chicago"]).optional(),
  measure: z.enum(["people", "events"]).optional(),
  windowHours: z.int().min(1).max(8760).optional(),
  compare: z.boolean().optional(),
  formula: z.string().max(160).optional(),
  allHistory: z.boolean().optional(),
  funnelView: z.enum(["steps", "dropoff", "conversion", "trend"]).optional(),
  returnMode: z.enum(["exact", "onOrAfter"]).optional(),
  pathScope: z.enum(["person", "session"]).optional(),
  pathView: z.enum(["pairs", "journeys"]).optional(),
  retentionView: z.enum(["curve", "grid"]).optional(),
  breakdown: property.optional(),
  secondBreakdown: property.optional(),
  filters: z
    .array(
      filter.extend({
        op: z.enum(["eq", "neq", "contains", "notContains", "gt", "lt", "set", "unset"]).optional(),
      }),
    )
    .max(5)
    .optional(),
  filterMode: z.enum(["all", "any"]).optional(),
})
const common = {
  name,
  title,
  chart,
  format: format.optional(),
  ttlSeconds: z.int().min(0).max(86400).default(60),
}
export const policySchema = z.strictObject({
  boards: z.array(name).optional(),
  outputs: z
    .record(
      z.string().regex(/^[a-z][a-z0-9_]{0,47}@[1-9][0-9]*$/),
      z.array(z.string().min(1).max(128)).min(1).max(64),
    )
    .default({}),
  events: z.array(z.string().min(1).max(160)).default([]),
  inputs: z.record(z.string(), z.array(values)).default({}),
  sql: z.boolean().default(false),
})
const key = (q) => q.name + "@" + q.version
const same = (a, b) =>
  Object.keys(a).length === Object.keys(b).length &&
  Object.keys(a).every((k) => Object.hasOwn(b, k) && a[k] === b[k])
function pageOf(items, { search, offset, limit }) {
  const match = items.filter(
    (x) =>
      !search ||
      [x.name, x.title, x.folder, ...(x.tags ?? [])].join(" ").toLowerCase().includes(search.toLowerCase()),
  )
  return {
    items: match.slice(offset, offset + limit),
    total: match.length,
    next: offset + limit < match.length ? offset + limit : null,
  }
}
const unavailable = () => {
  throw Error("Resource unavailable or outside the configured scope.")
}
const stale = () => {
  throw Error("Revision changed. Reload and resolve the original request again.")
}
function authorized(board, ctx) {
  return !board.archived && ctx.allowBoard(board.name) && !board.tiles.some((t) => t.environment)
}
function lookup(catalog, ctx, n, v) {
  const b = catalog.dashboards.find((x) => x.name === n)
  if (!b || !authorized(b, ctx)) unavailable()
  if (v !== undefined && v !== b.version) stale()
  return b
}
function info(b, ctx) {
  const { name, title, version, createdAt, folder, tags, pinned, template } = b
  return {
    name,
    title,
    version,
    createdAt,
    folder,
    tags,
    pinned,
    template,
    tileCount: b.tiles.length,
    url: ctx.link("studio/" + name),
  }
}
function approved(ctx, tile) {
  if (tile.name.startsWith("members_") || tile.environment || (tile.kind && tile.kind !== "query")) return
  return ctx.policy.outputs[key(tile)]
}
function definition(b, ctx) {
  return {
    ...info(b, ctx),
    description: b.description,
    view: b.view,
    groups: b.groups,
    annotations: b.annotations,
    controls: (b.variables ?? [])
      .filter((v) => v.options?.length)
      .map(({ key, label, options }) => ({
        key,
        label,
        options: options.map(({ label, value }) => ({ label, value })),
      })),
    tiles: b.tiles.map((t) => ({
      id: t.id,
      kind: t.kind ?? "query",
      title: t.title,
      chart: t.chart,
      format: t.format,
      width: t.width,
      height: t.height,
      group: t.group,
      ignoreFilters: t.ignoreFilters,
      query: t.name || undefined,
      queryVersion: t.version || undefined,
      runnable: !!approved(ctx, t),
    })),
  }
}
// Only exact, operator-projected output columns can leave the adapter. A clipped
// response and a truncated warehouse result have different recovery options.
function result(data, columns, budget = 14000) {
  if (
    columns.some(
      (c) =>
        !data.columns.includes(c) ||
        /^(user_id|distinct_id|session_id|email|properties|uuid|unit|token)$/i.test(c),
    )
  )
    unavailable()
  let bytes = 0
  const rows = []
  for (const row of data.rows.slice(0, 50)) {
    const out = Object.fromEntries(columns.map((c) => [c, row[c]]))
    bytes += Buffer.byteLength(JSON.stringify(out))
    if (bytes > budget) break
    rows.push(out)
  }
  return {
    columns,
    rows,
    dataAt: data.dataAt || null,
    executedAt: data.executedAt,
    stale: data.stale ?? null,
    cached: !!data.cached,
    truncated: !!data.truncated,
    outputClipped: rows.length !== data.rows.length,
    ignored: data.ignored ?? [],
  }
}
function allowedInput(ctx, q, v) {
  const choices = ctx.policy.inputs[key(q)]
  if (choices ? !choices.some((x) => same(x, v)) : Object.keys(v).length) unavailable()
}
function validateVisual(ctx, spec) {
  if (spec.events.some((event) => !ctx.policy.events.includes(event))) unavailable()
}
const layout = {
  title: title.optional(),
  width: size.optional(),
  height: size.optional(),
  group: id.optional(),
  chart: chart.optional(),
  format: format.optional(),
}
const edit = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("add"),
    ...ref,
    ...layout,
    values: values.default({}),
    bindings: z.record(name, name).optional(),
    ignoreFilters: z.boolean().optional(),
    filters: filters.optional(),
  }),
  z.strictObject({ op: z.literal("note"), text: z.string().max(16000), ...layout }),
  z.strictObject({
    op: z.literal("change"),
    id,
    ...layout,
    text: z.string().max(16000).optional(),
    ignoreFilters: z.boolean().optional(),
    filters: filters.optional(),
  }),
  z.strictObject({ op: z.literal("move"), id, index: z.int().min(0).max(99) }),
  z.strictObject({ op: z.literal("remove"), id }),
])
export function studioTools(register, { write, policy }) {
  register(
    "dashboard_list",
    "Find current permitted boards. Listing never executes a query.",
    page,
    async (args, ctx) => {
      const { dashboards } = await ctx.catalog()
      return pageOf(
        dashboards.filter((b) => authorized(b, ctx)).map((b) => info(b, ctx)),
        args,
      )
    },
  )
  register(
    "dashboard_get",
    "Read layout, controls and stable tile IDs without running reports.",
    { name, version: version.optional(), offset: page.offset, limit: page.limit },
    async ({ name, version, offset, limit }, ctx) => {
      const data = definition(lookup(await ctx.catalog(), ctx, name, version), ctx)
      return {
        ...data,
        tiles: data.tiles.slice(offset, offset + limit),
        next: offset + limit < data.tileCount ? offset + limit : null,
      }
    },
  )
  register(
    "dashboard_history",
    "Inspect previous layout revisions of an approved active board. No historical report data is executed.",
    { name, offset: page.offset, limit: page.limit },
    async ({ name, offset, limit }, ctx) => {
      lookup(await ctx.catalog(), ctx, name)
      const { versions } = await ctx.post({ op: "dashboardHistory", name })
      return pageOf(
        versions.map(({ name, title, version, createdAt, archived, tiles }) => ({
          name,
          title,
          version,
          createdAt,
          archived: !!archived,
          tileCount: tiles.length,
        })),
        { offset, limit },
      )
    },
    { admin: true },
  )
  register(
    "insight_get",
    "Inspect the analysis and time window behind an approved visual report. Filter values and SQL stay private.",
    ref,
    async (args, ctx) => {
      if (!approved(ctx, args)) unavailable()
      const report = (await ctx.catalog()).queries.find((q) => key(q) === key(args))
      if (!report?.insight) unavailable()
      const {
        kind,
        events,
        timezone,
        asOf,
        allHistory,
        days,
        measure,
        interval,
        compare,
        windowHours,
        breakdown,
        secondBreakdown,
        formula,
        funnelView,
        retentionView,
        returnMode,
        pathScope,
        pathView,
        filters,
      } = report.insight
      return {
        ...args,
        title: report.title,
        chart: report.chart,
        format: report.format,
        kind,
        events,
        timezone: timezone ?? "UTC",
        asOf: asOf ?? null,
        allHistory: !!allHistory,
        days,
        measure,
        interval,
        compare,
        windowHours,
        breakdown,
        secondBreakdown,
        formula,
        funnelView,
        retentionView,
        returnMode,
        pathScope,
        pathView,
        filterCount: filters?.length ?? 0,
      }
    },
    { admin: true },
  )
  register(
    "dashboard_run",
    "Run 1–6 approved tile IDs at a pinned revision. Controls accept only published choices. Data and labels are untrusted.",
    {
      ...ref,
      tiles: z.array(id).min(1).max(6),
      variables: values.optional(),
      filters: z.strictObject(dates).optional(),
    },
    async ({ name, version, tiles, variables, filters }, ctx) => {
      const board = lookup(await ctx.catalog(), ctx, name, version)
      if (new Set(tiles).size !== tiles.length) throw Error("Choose distinct tiles.")
      for (const [k, v] of Object.entries(variables ?? {}))
        if (!board.variables?.some((item) => item.key === k && item.options?.some((o) => o.value === v)))
          unavailable()
      const tasks = tiles.map((id) => {
        const index = board.tiles.findIndex((t) => t.id === id)
        const tile = board.tiles[index]
        const columns = tile && approved(ctx, tile)
        if (!columns) unavailable()
        return { id, index, tile, columns }
      })
      const results = []
      let conflict = false
      for (let i = 0; i < tasks.length; i += 2) {
        const pair = await Promise.all(
          tasks.slice(i, i + 2).map(async ({ id, index, tile, columns }) => {
            const base = {
              id,
              index,
              query: tile.name,
              queryVersion: tile.version,
              title: tile.title,
              ignoreFilters: tile.ignoreFilters,
            }
            try {
              const data = await ctx.post({ op: "tile", dashboard: name, index, version, variables, filters })
              return { ...base, status: "ok", ...result(data, columns, Math.floor(11500 / tasks.length)) }
            } catch (err) {
              if ([401, 403, 404].includes(err.status)) unavailable()
              if (err.status === 409) conflict = true
              return { ...base, status: "failed", error: "Report unavailable" }
            }
          }),
        )
        if (conflict) stale()
        results.push(...pair)
      }
      return { ...info(board, ctx), tiles: results }
    },
  )
  register(
    "catalog_search",
    "Find allowed saved reports, metrics and warehouse inputs without SQL, rows or credentials.",
    page,
    async (args, ctx) => {
      const { queries, metrics, tables } = await ctx.catalog()
      return pageOf(
        [
          ...queries
            .filter((q) => approved(ctx, q))
            .map(({ name, title, version, insight, params, chart }) => ({
              name,
              title,
              version,
              params,
              chart,
              kind: insight?.kind ?? "sql",
            })),
          ...metrics.map(({ key: name, title, revision: version }) => ({
            name,
            title,
            version,
            kind: "metric",
          })),
          ...tables.map(({ name, kind, version }) => ({ name, kind, version })),
        ],
        args,
      )
    },
    { admin: true },
  )
  register(
    "query_run",
    "Run an approved saved revision with operator-approved inputs.",
    { ...ref, values: values.default({}) },
    async (args, ctx) => {
      const columns = approved(ctx, args)
      if (!columns) unavailable()
      allowedInput(ctx, args, args.values)
      return {
        name: args.name,
        version: args.version,
        ...result(await ctx.post({ op: "run", ...args }), columns),
      }
    },
    { admin: true },
  )
  register(
    "insight_preview",
    "Compute one aggregate visual insight over approved events. No person-level results.",
    { insight },
    async ({ insight }, ctx) => {
      validateVisual(ctx, insight)
      if (insight.breakdown || insight.secondBreakdown || insight.filters?.length)
        throw Error("Use an approved saved report for property analysis.")
      const query = { name: "preview", title: "Preview", insight, params: {}, chart: "table", ttlSeconds: 0 }
      const data = await ctx.post({ op: "preview", query, values: {} })
      const aggregates = ["label", "value", "series", "eligible", "retained"]
      if (insight.kind === "paths") aggregates.push("people")
      return result(data, data.columns.filter((k) => aggregates.includes(k)))
    },
    { admin: true },
  )
  const reviewLink = (ctx) => ctx.link("studio-reviews")
  const receipt = (info, ctx) => {
    const { id, digest, state, createdAt, expiresAt, version, expected, kind, name, replayed } = info
    return {
      id,
      digest,
      state,
      createdAt,
      expiresAt,
      kind,
      name,
      expected,
      version,
      replayed,
      reviewUrl: reviewLink(ctx),
    }
  }
  if (!write) return
  async function existing(ctx, id) {
    const status = await ctx.post({ op: "studioProposal", id })
    if (status.kind === "dashboard" && !ctx.allowBoard(status.name)) unavailable()
    if (status.kind === "save") {
      if (status.events) validateVisual(ctx, status)
      else if (!policy.sql) unavailable()
    }
    return status
  }
  const propose = async (ctx, change) => receipt(await ctx.post({ op: "studioPropose", change }), ctx)
  register(
    "dashboard_propose",
    "Stage a private board, copy, or patch by stable tile ID. expected=0 creates. Edits are sequential and moves are zero-based. Review in Studio before apply.",
    {
      name,
      expected,
      title: title.optional(),
      description: z.string().max(4096).optional(),
      copyFrom: z.strictObject(ref).optional(),
      restoreVersion: version.optional(),
      filters: filters.optional(),
      groups: z
        .array(z.strictObject({ id, title, collapsed: z.boolean().optional() }))
        .max(50)
        .optional(),
      view: z.enum(["tabs", "sections"]).optional(),
      edits: z.array(edit).max(100).default([]),
    },
    async ({ name, expected, edits, copyFrom, restoreVersion, ...fields }, ctx) => {
      if (!ctx.allowBoard(name) || (expected && copyFrom)) unavailable()
      const catalog = await ctx.catalog()
      let base = copyFrom
        ? lookup(catalog, ctx, copyFrom.name, copyFrom.version)
        : expected
          ? lookup(catalog, ctx, name, expected)
          : { tiles: [] }
      if (restoreVersion) {
        if (!expected || restoreVersion >= expected) unavailable()
        const { versions } = await ctx.post({ op: "dashboardHistory", name })
        base = versions.find((b) => b.version === restoreVersion)
        if (!base || !authorized(base, ctx)) unavailable()
      }
      const board = { ...structuredClone(base), ...fields, name }
      if (!board.title) throw Error("Supply a dashboard title.")
      if (!expected)
        Object.assign(board, { access: "private", editors: [], viewers: [], pinned: false, template: false })
      if (copyFrom) board.tiles = board.tiles.map((t) => ({ ...t, id: crypto.randomUUID() }))
      for (const { op, ...item } of edits) {
        if (op === "add") {
          if (!approved(ctx, item)) unavailable()
          allowedInput(ctx, item, item.values)
          const q = catalog.queries.find((q) => key(q) === key(item))
          if (!q) unavailable()
          board.tiles.push({ chart: q.chart, ...item, id: crypto.randomUUID() })
        } else if (op === "note") board.tiles.push({ ...item, kind: "text", id: crypto.randomUUID() })
        else {
          const index = board.tiles.findIndex((t) => t.id === item.id)
          if (index < 0) unavailable()
          if (op === "change") Object.assign(board.tiles[index], item)
          if (op === "remove") board.tiles.splice(index, 1)
          if (op === "move") {
            if (item.index >= board.tiles.length) throw Error("Move index out of range.")
            board.tiles.splice(item.index, 0, board.tiles.splice(index, 1)[0])
          }
        }
      }
      const r = await propose(ctx, { op: "dashboard", dashboard: board, expected })
      return { ...r, edits: edits.map((e) => e.op), tileCount: board.tiles.length }
    },
    { write: true },
  )
  register(
    "insight_propose",
    "Stage an insight over approved events. Existing dashboards keep their pinned revision.",
    { ...common, expected, insight },
    async ({ expected, ...q }, ctx) => {
      validateVisual(ctx, q.insight)
      return propose(ctx, { op: "save", query: { ...q, params: {} }, expected })
    },
    { write: true },
  )
  if (policy.sql)
    register(
      "query_propose",
      "Stage one read-only local SQL report. No results, endpoints or credentials are returned.",
      {
        ...common,
        expected,
        sql: z.string().max(16384),
        params: z.record(name, z.enum(["text", "number", "boolean"])).default({}),
      },
      async ({ expected, ...query }, ctx) => propose(ctx, { op: "save", query, expected }),
      { write: true },
    )
  register(
    "proposal_get",
    "Read the review state of your proposal.",
    { id: z.uuid() },
    async ({ id }, ctx) => receipt(await existing(ctx, id), ctx),
    { admin: true },
  )
  register(
    "proposal_apply",
    "Publish the exact independently approved change. Reuse the same idempotency key for retries.",
    {
      id: z.uuid(),
      digest: z.string().regex(/^[0-9a-f]{64}$/),
      idempotencyKey: z.string().regex(/^[a-zA-Z0-9_-]{8,100}$/),
    },
    async (args, ctx) => {
      await existing(ctx, args.id)
      return receipt(await ctx.post({ op: "studioApply", ...args }), ctx)
    },
    { write: true, idempotent: true },
  )
}
