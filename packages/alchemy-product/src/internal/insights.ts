import { compileFormula } from "./insight-formula.ts"

export const chartTypes = [
  "line",
  "bar",
  "number",
  "table",
  "area",
  "cumulative",
  "stacked",
  "pie",
  "donut",
  "horizontal",
  "heatmap",
  "funnel",
  "flow",
  "journey",
  "scatter",
] as const
export type ValueFormat = "number" | "percent" | "usd" | "duration"

export const filterOperators = {
  eq: "Equals",
  neq: "Doesn’t equal",
  contains: "Contains",
  notContains: "Doesn’t contain",
  gt: "Greater than",
  lt: "Less than",
  set: "Is set",
  unset: "Is missing",
}
type Filter = { property: string; value: string; op?: keyof typeof filterOperators }

export type Insight = {
  kind: "trend" | "funnel" | "retention" | "paths" | "stickiness" | "lifecycle"
  events: string[]
  /** An event-shaped warehouse table or model. The default is captured events. */
  source?: string
  timezone?: "UTC" | "America/Chicago"
  /** A funnel can also span the entire available source history. */
  allHistory?: boolean
  /** Calendar dates through and including today. */
  days: number
  interval?: "day" | "week"
  measure?: "people" | "events"
  windowHours?: number
  breakdown?: string
  secondBreakdown?: string
  filters?: Filter[]
  filterMode?: "all" | "any"
  /** Dashboard restrictions always apply in addition to the visual filter group. */
  dashboardFilters?: Filter[]
  compare?: boolean
  formula?: string
  funnelView?: "steps" | "dropoff" | "conversion" | "trend"
  retentionView?: "curve" | "grid"
  returnMode?: "exact" | "onOrAfter"
  pathScope?: "person" | "session"
  /** Journeys count one observed prefix of up to five selected events per person or session. */
  pathView?: "pairs" | "journeys"
  /** Pin the evaluation instant for a reproducible comparison. Defaults to query time. */
  asOf?: number
}

export function isEventMetric(insight: Insight | undefined): insight is Insight {
  return (
    !!insight &&
    insight.kind === "trend" &&
    insight.events.length === 1 &&
    (insight.source ?? "events") === "events" &&
    insight.measure !== "events" &&
    !insight.breakdown &&
    !insight.secondBreakdown &&
    !insight.filters?.length &&
    !insight.dashboardFilters?.length &&
    !insight.compare &&
    !insight.formula
  )
}

function literal(value: string, max = 160) {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > max ||
    value !== value.trim() ||
    /[;\x00-\x1f]|--|\/\*|\*\//.test(value)
  )
    throw Error(
      "Use a nonblank name or value of at most " + max + " characters, without SQL comments or semicolons",
    )
  return "'" + value.replaceAll("'", "''") + "'"
}

function path(name: string) {
  if (typeof name !== "string" || !/^[A-Za-z0-9_$.-]{1,64}$/.test(name) || name.includes("--"))
    throw Error("Use a top-level event property of up to 64 letters, numbers, underscores, dots, $ or -")
  return `'$."${name}"'`
}
function property(name: string, basin = false) {
  if (basin) {
    path(name)
    return "json_as_text(properties," + literal(name) + ")"
  }
  // A period in a key is literal. JSON booleans should read 'true' or 'false', not 1 or 0.
  const key = path(name)
  return `CASE json_type(properties,${key}) WHEN 'true' THEN 'true' WHEN 'false' THEN 'false'
    ELSE CAST(json_extract(properties,${key}) AS TEXT) END`
}
function filter(f: Filter, basin: boolean): string {
  if (!f || typeof f !== "object") throw Error("Expected a property and value for each filter")
  const key = path(f.property)
  const prop = property(f.property, basin)
  const extract = basin ? prop : `json_extract(properties,${key})`
  if (f.op === "set" || f.op === "unset") return `${extract} IS ${f.op === "set" ? "NOT " : ""}NULL`
  const value = literal(f.value)
  switch (f.op) {
    case undefined:
    case "eq":
      return prop + " = " + value
    // Negative filters include missing and JSON null values. Compose with
    // "Is set" when only known values should qualify.
    case "neq":
      return prop + (basin ? " IS DISTINCT FROM " : " IS NOT ") + value
    case "contains":
      return `instr(${prop},${value}) > 0`
    case "notContains":
      return `coalesce(instr(${prop},${value}),0) = 0`
    case "gt":
    case "lt":
      if (!Number.isFinite(Number(f.value))) throw Error("Use a numeric comparison value")
      if (basin)
        return `coalesce(json_get_float(properties,${literal(f.property)}),json_get_int(properties,${literal(f.property)})) ${f.op === "gt" ? ">" : "<"} ${Number(f.value)}`
      return `(json_type(properties,${key}) IN ('integer','real') AND json_extract(properties,${key}) ${f.op === "gt" ? ">" : "<"} ${Number(f.value)})`
    default:
      throw Error("Unknown property filter operator")
  }
}

function check(spec: Insight) {
  if (!spec || !["trend", "funnel", "retention", "paths", "stickiness", "lifecycle"].includes(spec.kind))
    throw Error("Unknown insight type")
  if (
    spec.source !== undefined &&
    (typeof spec.source !== "string" ||
      !/^[a-z][a-z0-9_]{0,47}$/.test(spec.source) ||
      /^(ws_|sqlite_|pragma_|constructor$|prototype$)/.test(spec.source))
  )
    throw Error("Use the name of an event table or model")
  if (spec.timezone !== undefined && !["UTC", "America/Chicago"].includes(spec.timezone))
    throw Error("Unsupported reporting time zone")
  if (
    spec.allHistory !== undefined &&
    (typeof spec.allHistory !== "boolean" || (spec.allHistory && spec.kind !== "funnel"))
  )
    throw Error("All history is available for funnels")
  if (!Number.isInteger(spec.days) || spec.days < 1 || spec.days > 90) throw Error("Use 1–90 days")
  if (spec.interval !== undefined && !["day", "week"].includes(spec.interval)) throw Error("Use day or week")
  if (spec.measure !== undefined && !["people", "events"].includes(spec.measure))
    throw Error("Use people or events")
  if (
    spec.windowHours !== undefined &&
    (!Number.isInteger(spec.windowHours) || spec.windowHours < 1 || spec.windowHours > 8760)
  )
    throw Error("Use a conversion window of 1–8760 hours")
  if (
    spec.asOf !== undefined &&
    (!Number.isSafeInteger(spec.asOf) || spec.asOf < 0 || spec.asOf > 253402300799999)
  )
    throw Error("Use an evaluation instant in Unix milliseconds")
  if (
    !Array.isArray(spec.events) ||
    spec.events.length < 1 ||
    spec.events.length > 6 ||
    (spec.kind === "funnel" && (spec.events.length < 2 || spec.events.length > 5)) ||
    (spec.kind === "retention" && spec.events.length !== 2) ||
    ((spec.kind === "stickiness" || spec.kind === "lifecycle") && spec.events.length !== 1)
  )
    throw Error(
      "Use 1–6 events for trends and paths, 2–5 steps for funnels, two events for retention or one activity event",
    )
  if ((spec.kind === "trend" || spec.kind === "paths") && new Set(spec.events).size !== spec.events.length)
    throw Error("Choose distinct events")
  for (const group of [spec.filters, spec.dashboardFilters]) {
    if (group !== undefined && (!Array.isArray(group) || group.length > 5))
      throw Error("Use up to five filters per group")
  }
  if (spec.filterMode !== undefined && !["all", "any"].includes(spec.filterMode))
    throw Error("Use all or any filters")
  if (spec.secondBreakdown !== undefined && (!spec.breakdown || spec.secondBreakdown === spec.breakdown))
    throw Error("Choose two different breakdown properties")
  if (spec.compare !== undefined && (typeof spec.compare !== "boolean" || spec.kind !== "trend"))
    throw Error("Period comparisons require a trend")
  if (spec.formula !== undefined && spec.kind !== "trend") throw Error("Formulas require a trend")
  if (
    spec.funnelView !== undefined &&
    (spec.kind !== "funnel" || !["steps", "dropoff", "conversion", "trend"].includes(spec.funnelView))
  )
    throw Error("Unknown funnel view")
  if (
    spec.retentionView !== undefined &&
    (spec.kind !== "retention" || !["curve", "grid"].includes(spec.retentionView))
  )
    throw Error("Unknown retention view")
  if (
    spec.returnMode !== undefined &&
    (spec.kind !== "retention" || !["exact", "onOrAfter"].includes(spec.returnMode))
  )
    throw Error("Choose exact or on-or-after retention")
  if (
    spec.pathScope !== undefined &&
    (spec.kind !== "paths" || !["person", "session"].includes(spec.pathScope))
  )
    throw Error("Choose paths by person or session")
  if (
    spec.pathView !== undefined &&
    (spec.kind !== "paths" || !["pairs", "journeys"].includes(spec.pathView))
  )
    throw Error("Choose pairs or journeys for a paths insight")
  if (spec.allHistory && spec.funnelView === "trend")
    throw Error("Choose a bounded window for conversion over time")
}

const day = 86400000
// The date label belongs to the local civil day, whose midnight may change
// offset around DST. Emit one CASE branch per offset change, not one per day.
function calendar(spec: Insight, basin: boolean) {
  const now = spec.asOf ?? Date.now()
  const chicago = spec.timezone === "America/Chicago"
  const formatter = chicago
    ? new Intl.DateTimeFormat("en-CA", {
        timeZone: spec.timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      })
    : undefined
  const civil = (time: number) => {
    if (!formatter) return Math.floor(time / day) * day
    const parts = Object.fromEntries(formatter.formatToParts(time).map((p) => [p.type, p.value]))
    return Date.UTC(+parts.year, +parts.month - 1, +parts.day)
  }
  const offset = (date: number) =>
    !chicago ? 0 : civil(date + 5 * 3600000) === date ? 5 * 3600000 : 6 * 3600000
  const step = spec.interval === "week" ? 7 : 1
  const week = (date: number) => (step === 1 ? date : date - new Date(date).getUTCDay() * day)
  const today = civil(now)
  const start = today - (spec.days - 1) * day
  const oldest = spec.compare
    ? start - spec.days * day
    : spec.kind === "lifecycle"
      ? week(start) - step * day
      : start
  let delta = offset(oldest)
  let local = "timestamp - " + delta
  if (chicago) {
    for (let d = oldest + day; d <= today; d += day) {
      const next = offset(d)
      // Switch at midday on the preceding date. Both offsets yield that same
      // date then, and the new offset must already apply before midnight.
      if (next !== delta)
        local = `CASE WHEN timestamp >= ${d - day / 2} THEN timestamp - ${next} ELSE ${local} END`
      delta = next
    }
  }
  // Shift previous dates before bucketing. This also aligns partial weeks when
  // the comparison window doesn't contain a whole number of weeks.
  const first = start + offset(start)
  const previous = spec.compare ? `timestamp < ${first}` : "0"
  const prior = basin && spec.compare ? `CASE WHEN ${previous} THEN 1 ELSE 0 END` : previous
  const aligned = spec.compare ? `(${local}) + (${prior}) * ${spec.days * day}` : local
  const instant = `to_timestamp_millis(${aligned})`
  const sunday = `date_trunc('week',${instant} + interval '1 day') - interval '1 day'`
  const bucket = basin
    ? `to_char(${step === 7 ? sunday : instant},'%Y-%m-%d')`
    : `date((${aligned}) / 1000.0,'unixepoch'${step === 7 ? ",'-6 days','weekday 0'" : ""})`
  const iso = (date: number) => "'" + new Date(week(date)).toISOString().slice(0, 10) + "'"
  return {
    now,
    step,
    bucket,
    previous: prior,
    first: oldest + offset(oldest),
    start: iso(start),
    end: iso(today),
  }
}

const offsets = `_digits(n) AS (VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9)),
  _offsets(n) AS (SELECT a.n+10*b.n FROM _digits a, _digits b)`
const joinSeries = (...parts: (string | false | undefined)[]) =>
  parts.filter(Boolean).join(" || ' · ' || ") || "''"
const uniquePeople = (sql: string, label: string, series?: string, labelLimit = 512) => `${sql}
  SELECT DISTINCT user_id FROM _points
  WHERE label = ${literal(label, labelLimit)} AND series = ${series === undefined || series === "" ? "''" : literal(series, 1024)}
    AND user_id IS NOT NULL AND user_id <> '' ORDER BY user_id`

// cohortSQL is a server-resolved, pinned membership query, never a field
// accepted from a visual report or dashboard definition.
export function compileInsight(spec: Insight, cohortSQL?: string): string {
  return compile(spec, undefined, cohortSQL)
}
export function compileDrill(spec: Insight, label: string, series?: string, cohortSQL?: string): string {
  if (spec.formula) throw Error("Open an event series to inspect people behind a formula")
  return compile(spec, { label, ...(series !== undefined ? { series } : {}) }, cohortSQL)
}

export function compileDialect(
  spec: Insight,
  dialect: "sqlite" | "basin",
  point?: { label: string; series?: string },
) {
  if (dialect !== "sqlite" && dialect !== "basin") throw Error("Unsupported dialect")
  if (point && spec.formula) throw Error("Cannot drill a formula")
  if (dialect === "basin" && spec.pathView === "journeys")
    throw Error("Unsupported Basin JSON journey aggregation")
  return compile(spec, point, undefined, dialect === "basin")
}

function compile(
  spec: Insight,
  point?: { label: string; series?: string },
  cohortSQL?: string,
  basin = false,
): string {
  check(spec)
  const events = Array.from(spec.events, (event) => literal(event))
  const filters = Array.from(spec.filters ?? [], (f) => filter(f, basin))
  const dashboard = Array.from(spec.dashboardFilters ?? [], (f) => filter(f, basin))
  const where = [
    filters.length && "(" + filters.join(spec.filterMode === "any" ? " OR " : " AND ") + ")",
    ...dashboard,
    cohortSQL && `user_id IN (SELECT user_id FROM (${cohortSQL}))`,
  ]
    .filter(Boolean)
    .map((clause) => "AND " + clause)
    .join("\n      ")
  const by = spec.breakdown !== undefined
  const dimension = (key?: string) =>
    key === undefined ? undefined : `coalesce(${property(key, basin)}, '(missing)')`
  const series = joinSeries(dimension(spec.breakdown), dimension(spec.secondBreakdown))
  const projection = by ? "series, " : ""
  const { now, step, bucket, previous, first, start, end } = calendar(spec, basin)
  const unrestricted = spec.allHistory || spec.kind === "lifecycle"
  const sessions = spec.pathScope === "session"
  const data = `WITH _filtered AS (
    SELECT user_id, event, timestamp, ${sessions ? "session_id," : ""} ${series} AS series, ${bucket} AS bucket, ${previous} AS prior
    FROM "${spec.source ?? "events"}"
    WHERE ${unrestricted ? "" : "timestamp >= " + first + " AND "}timestamp <= ${now}
      AND event IN (${events.join(", ")})
      ${spec.kind === "trend" && spec.measure === "events" ? "" : "AND user_id IS NOT NULL AND user_id <> ''"}
      ${sessions ? "AND session_id IS NOT NULL AND session_id <> ''" : ""}
      ${where}
  )`
  const days = (date: string) =>
    basin ? `date_part('epoch',cast(${date} as date))/86400` : `julianday(${date})`
  const axis = basin
    ? `${offsets}, _buckets AS (
    SELECT to_char(cast(${end} as date) - cast(n * ${step} as int),'%Y-%m-%d') AS bucket
    FROM _offsets WHERE n * ${step} <= ${days(end)} - ${days(start)}
  )`
    : `${offsets}, _buckets AS (
    SELECT date(${end}, '-'||(n * ${step})||' days') AS bucket
    FROM _offsets WHERE n * ${step} <= julianday(${end}) - julianday(${start})
  )`
  const groups = (table: string) =>
    `_groupset AS (${by ? "SELECT DISTINCT series FROM " + table : "SELECT '' AS series"})`
  const people = (sql: string) => uniquePeople(sql, point!.label, point!.series)

  if (spec.kind === "trend") {
    const multi = events.length > 1 && spec.formula === undefined
    const name = joinSeries(
      multi && (point ? "event" : "_events.event"),
      by && (point ? "series" : "_groupset.series"),
      spec.compare &&
        `CASE WHEN ${point ? "prior" : "_periods.prior"} = 1 THEN 'Previous' ELSE 'Current' END`,
    )
    if (point)
      return people(`${data}, _points AS (SELECT user_id,bucket AS label,${name} AS series FROM _filtered)`)
    const periods = spec.compare ? "_periods(prior) AS (VALUES (0),(1))" : "_periods(prior) AS (VALUES (0))"
    const count = spec.measure === "events" ? "*" : "DISTINCT user_id"
    const aggregate =
      spec.formula === undefined
        ? `count(${count}) AS total`
        : events
            .map(
              (event, i) =>
                `count(${count}) FILTER (WHERE event = ${event}) AS _count${String.fromCharCode(65 + i)}`,
            )
            .join(", ")
    const value =
      spec.formula === undefined ? "coalesce(total,0)" : compileFormula(spec.formula, events.length)
    const eventKey = multi ? ", event" : ""
    return `${data}, ${axis}, ${groups("_filtered")}, ${periods},
    ${multi ? "_events(event) AS (VALUES " + events.map((e) => "(" + e + ")").join(",") + ")," : ""}
    _totals AS (
      SELECT bucket, series, prior${eventKey}, ${aggregate}
      FROM _filtered GROUP BY bucket, series, prior${eventKey}
    )
    SELECT _buckets.bucket AS label, ${name === "''" ? "" : name + " AS series,"} ${value} AS value
    FROM _buckets CROSS JOIN _groupset CROSS JOIN _periods ${multi ? "CROSS JOIN _events" : ""}
    LEFT JOIN _totals USING(bucket,series,prior${eventKey})
    ORDER BY _buckets.bucket, _periods.prior, ${name === "''" ? "_groupset.series" : "series"}`
  }

  if (spec.kind === "paths") {
    const partition = sessions ? "user_id, session_id" : "user_id"
    const order = `PARTITION BY ${partition} ORDER BY timestamp,event,series`
    if (spec.pathView === "journeys") {
      // Keep repeats and single-event exits. Rank the filtered events once,
      // then aggregate only the observed prefix, including its first breakdown.
      const depth = 5
      const journeys = `${data}, _ranked AS (
        SELECT ${partition},event,series,row_number() OVER (${order}) AS step FROM _filtered
      ), _points AS (
        SELECT user_id,max(series) FILTER (WHERE step = 1) AS series,
          json_group_array(event ORDER BY step) AS label
        FROM _ranked WHERE step <= ${depth} GROUP BY ${partition}
      )`
      // JSON can double every quote or backslash in a 160-character event name.
      if (point) return uniquePeople(journeys, point.label, point.series, 1 + depth * (160 * 2 + 3))
      return `${journeys} SELECT label,${projection} count(*) AS value, count(DISTINCT user_id) AS people
        FROM _points GROUP BY label,series ORDER BY value DESC,label,series`
    }
    // The label is also the drill key. If an event contains the separator, a
    // stable source index keeps A → B → C unambiguous even in the data table.
    const prefix = spec.events.some((name) => name.includes("→"))
      ? "CASE event " + events.map((event, i) => `WHEN ${event} THEN '${i + 1}. '`).join(" ") + " END || "
      : ""
    const paths = `${data}, _links AS (
      SELECT user_id, series, event, lead(event) OVER (${order}) AS next_event
      FROM _filtered
    ), _points AS (
      SELECT user_id,series,event AS source,next_event AS target,${prefix}event || ' → ' || next_event AS label
      FROM _links WHERE next_event IS NOT NULL
    )`
    if (point) return people(paths)
    return `${paths} SELECT label,${projection} count(*) AS value, count(DISTINCT user_id) AS people,source,target
      FROM _points GROUP BY source,target,series,label ORDER BY value DESC,label,series`
  }
  if (spec.kind === "stickiness") {
    const active = `${data}, _points AS (
      SELECT user_id,series,CAST(count(DISTINCT bucket) AS TEXT) AS label
      FROM _filtered GROUP BY user_id,series
    )`
    if (point) return people(active)
    return `${active} SELECT label,${projection} count(*) AS value FROM _points
      GROUP BY label,series ORDER BY CAST(label AS INTEGER),series`
  }
  if (spec.kind === "lifecycle") {
    // Keep a pre-window occurrence to distinguish returning and first-time
    // users. Dormancy needs a complete inactive period. Omit the unfinished
    // value from both the data and drill rather than reporting zero churn.
    const observable = `(status <> 'Dormant' OR bucket < ${end})`
    const status = joinSeries("status", by && "series")
    const lifecycle = `${data}, _active AS (
      SELECT user_id,series,bucket,lag(bucket) OVER w AS prev,lead(bucket) OVER w AS following
      FROM (SELECT DISTINCT user_id,series,bucket FROM _filtered)
      WINDOW w AS (PARTITION BY user_id,series ORDER BY bucket)
    ), _classified AS (
      SELECT user_id,series,bucket,CASE WHEN prev IS NULL THEN 'New'
        WHEN ${days("bucket")}-${days("prev")} = ${step} THEN 'Returning' ELSE 'Resurrected' END AS status FROM _active
      UNION ALL
      SELECT user_id,series,${basin ? `to_char(cast(bucket as date) + ${step},'%Y-%m-%d')` : `date(bucket,'+${step} days')`},'Dormant' FROM _active
      WHERE following IS NULL OR ${days("following")}-${days("bucket")} > ${step}
    ), _points AS (
      SELECT user_id, bucket AS label,${status} AS series FROM _classified
      WHERE bucket BETWEEN ${start} AND ${end} AND ${observable}
    )`
    if (point) return people(lifecycle)
    return `${lifecycle}, ${axis}, ${groups("_filtered")},
      _status(status) AS (VALUES ('New'),('Returning'),('Resurrected'),('Dormant')),
      _labels AS (SELECT bucket AS label,${status} AS series FROM _buckets CROSS JOIN _groupset CROSS JOIN _status
        WHERE ${observable})
      SELECT label,series,count(user_id) AS value FROM _labels LEFT JOIN _points USING(label,series)
      GROUP BY label,series ORDER BY label,series`
  }

  // A person's first entry determines their group even if event properties change.
  const entries = `${data}, _entrants AS (
    SELECT user_id, series, bucket, timestamp AS started FROM (
      SELECT *, row_number() OVER (PARTITION BY user_id ORDER BY timestamp, series) AS rn
      FROM _filtered WHERE event = ${events[0]}
    ) WHERE rn = 1
  )`
  if (spec.kind === "funnel") {
    const window = (spec.windowHours ?? 24) * 3600000
    const stages = events.slice(1).map(
      (event, i) => `_stage${i + 1} AS (
      SELECT p.user_id, p.series, p.bucket, p.started, min(e.timestamp) AS reached
      FROM _stage${i} p JOIN _filtered e ON e.user_id = p.user_id
      WHERE e.event = ${event} AND e.timestamp > p.reached AND e.timestamp <= p.started + ${window}
      GROUP BY p.user_id, p.series, p.bucket, p.started
    )`,
    )
    const funnel = `${entries}, ${groups("_entrants")},
    _stage0 AS (SELECT user_id, series, bucket, started, started AS reached FROM _entrants),
    ${stages.join(",\n    ")}`
    const last = "_stage" + (events.length - 1)
    if (spec.funnelView === "trend") {
      if (point) return people(`${funnel}, _points AS (SELECT user_id,series,bucket AS label FROM ${last})`)
      return `${funnel} SELECT e.bucket AS label,${by ? "e.series," : ""}
        round(100.0 * count(s.user_id)/count(*),2) AS value, count(s.user_id) AS converted, count(*) AS entrants
        FROM _entrants e LEFT JOIN ${last} s ON e.user_id=s.user_id GROUP BY e.bucket,e.series ORDER BY e.bucket,e.series`
    }
    const duplicate = new Set(events).size < events.length
    const drop = spec.funnelView === "dropoff"
    const steps = events
      .map((event, i) => {
        const label = duplicate ? `'${i + 1}. '||${event}` : event
        const from = drop
          ? `_stage${i - 1} p LEFT JOIN _stage${i} s ON s.user_id=p.user_id WHERE s.user_id IS NULL`
          : `_stage${i} p`
        return { label, from, i }
      })
      .slice(drop ? 1 : 0)
    const members = steps.map(
      ({ label, from, i }) => `SELECT ${i} AS step,${label} AS label,p.user_id,p.series FROM ${from}`,
    )
    const points = `${funnel}, _points AS (${members.join(" UNION ALL ")})`
    if (point) return people(points)
    const conversion = spec.funnelView === "conversion"
    return `${points}, _steps(step,label) AS (VALUES ${steps.map(({ label, i }) => "(" + i + "," + label + ")").join(",")}),
    _sizes AS (SELECT series,count(*) AS entrants FROM _entrants GROUP BY series)
    SELECT _steps.label,${by ? "_groupset.series," : ""} ${conversion ? "round(100.0 * count(user_id)/max(entrants),2)" : "count(user_id)"} AS value
    FROM _steps CROSS JOIN _groupset LEFT JOIN _points ON _steps.step=_points.step AND _groupset.series=_points.series LEFT JOIN _sizes ON _sizes.series=_groupset.series
    GROUP BY _steps.step,_steps.label,_groupset.series ORDER BY _steps.step,_groupset.series`
  }

  // Return rate excludes the current unfinished period. Keep the cohort
  // dimension for a grid, or combine cohorts using their eligible populations.
  const grid = spec.retentionView === "grid"
  const cohort = joinSeries(grid && "p.bucket", by && "p.series")
  const period = (column: string) => `'${step === 7 ? "Week" : "Day"} '||${column}`
  const returns = `${entries}, ${offsets}, _visits AS (
    SELECT DISTINCT p.user_id, ${cohort} AS series,
      CAST((${days("e.bucket")} - ${days("p.bucket")}) / ${step} AS INTEGER) AS n
    FROM _entrants p JOIN _filtered e ON e.user_id = p.user_id
    WHERE e.event = ${events[1]} AND e.bucket > p.bucket AND e.bucket < ${end}
  )`
  // Use the last complete return for each entrant. A later return counts once
  // in each eligible interval, even if the person returned several times.
  const returned =
    returns +
    ", _returned AS (" +
    (spec.returnMode === "onOrAfter"
      ? "SELECT user_id,series,n FROM (SELECT user_id,series,max(n) AS last_visit FROM _visits GROUP BY user_id,series) JOIN _offsets ON n BETWEEN 1 AND last_visit"
      : "SELECT * FROM _visits") +
    ")"
  if (point)
    return people(`${returned}, _points AS (SELECT user_id,series,${period("n")} AS label FROM _returned)`)
  return `${returned},
  _cohorts AS (
    SELECT ${cohort} AS series, (${days(end)} - ${days("p.bucket")}) / ${step} AS age, count(*) AS people
    FROM _entrants p GROUP BY p.series,p.bucket
  ),
  _eligible AS (
    SELECT series, n, sum(people) AS eligible FROM _cohorts JOIN _offsets ON n > 0 AND n < age GROUP BY series, n
  ),
  _returns AS (SELECT series,n,count(*) AS retained FROM _returned GROUP BY series,n)
  SELECT ${period("_eligible.n")} AS label, ${grid || by ? "_eligible.series," : ""} round(100.0*coalesce(retained,0)/eligible,2) AS value,
    coalesce(retained,0) AS retained, eligible
  FROM _eligible LEFT JOIN _returns USING(n,series) ORDER BY _eligible.n, _eligible.series`
}
