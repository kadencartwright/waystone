// Saved visual reports and SQL endpoints execute through the same read-only path.
// All interpolated values are checked here, including on calls from outside the UI.
export type Insight = {
  kind: "trend" | "funnel" | "retention"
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
  filters?: { property: string; value: string }[]
  /** Pin the evaluation instant for a reproducible comparison. Defaults to query time. */
  asOf?: number
}

function literal(value: string) {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 160 ||
    value !== value.trim() ||
    /[;\x00-\x1f]|--|\/\*|\*\//.test(value)
  )
    throw Error(
      "Use a nonblank event name or filter value of at most 160 characters, without SQL comments or semicolons",
    )
  return "'" + value.replaceAll("'", "''") + "'"
}

function property(name: string) {
  if (typeof name !== "string" || !/^[A-Za-z0-9_$.-]{1,64}$/.test(name) || name.includes("--"))
    throw Error("Use a top-level event property of up to 64 letters, numbers, underscores, dots, $ or -")
  // A period in a key is literal. JSON booleans should read 'true' or 'false', not 1 or 0.
  const path = `'$."${name}"'`
  return `CASE json_type(properties,${path}) WHEN 'true' THEN 'true' WHEN 'false' THEN 'false'
    ELSE CAST(json_extract(properties,${path}) AS TEXT) END`
}

function check(spec: Insight) {
  if (!spec || !["trend", "funnel", "retention"].includes(spec.kind)) throw Error("Unknown insight type")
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
    (spec.kind === "trend" && spec.events.length !== 1) ||
    (spec.kind === "funnel" && (spec.events.length < 2 || spec.events.length > 5)) ||
    (spec.kind === "retention" && spec.events.length !== 2)
  )
    throw Error("Use one event for trends, 2–5 ordered steps for funnels, and two events for retention")
  if (spec.filters !== undefined && (!Array.isArray(spec.filters) || spec.filters.length > 5))
    throw Error("Use up to five filters")
}

// At most 90 periods. Generate the axis independently of the data so a zero day
// in an existing series remains visible and a missing funnel stage shows zero.
const offsets = `_digits(n) AS (VALUES (0),(1),(2),(3),(4),(5),(6),(7),(8),(9)),
  _offsets(n) AS (SELECT a.n+10*b.n FROM _digits a, _digits b)`

export function compileInsight(spec: Insight): string {
  check(spec)
  const events = Array.from(spec.events, literal)
  const filters = Array.from(spec.filters ?? [], (f) => {
    if (!f || typeof f !== "object") throw Error("Expected a property and value for each filter")
    return `AND ${property(f.property)} = ${literal(f.value)}`
  })
  const by = spec.breakdown !== undefined
  const series = spec.breakdown === undefined ? "''" : `coalesce(${property(spec.breakdown)}, '(missing)')`
  const projection = by ? "series, " : ""
  const now = spec.asOf ?? "CAST(unixepoch('now','subsec')*1000 AS INTEGER)"
  const step = spec.interval === "week" ? 7 : 1
  const week = step === 7 ? ",'-6 days','weekday 0'" : ""
  let first = `unixepoch(${now}/1000,'unixepoch','start of day','-${spec.days - 1} days')*1000`
  let period = (ms: string | number) => `date(${ms}/1000,'unixepoch'${week})`
  if (spec.timezone === "America/Chicago" && !spec.allHistory) {
    // Resolve local midnights with the runtime's timezone database. Each day can
    // last 23, 24 or 25 hours. Generate boundaries once per execution.
    const end = spec.asOf ?? Date.now()
    const day = 86400000
    const calendar = new Intl.DateTimeFormat("en-CA", {
      timeZone: spec.timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
    const dateKey = (time: number) => {
      const parts = Object.fromEntries(calendar.formatToParts(time).map((part) => [part.type, part.value]))
      return parts.year + "-" + parts.month + "-" + parts.day
    }
    const today = Date.parse(dateKey(end) + "T00:00:00Z")
    const dates = Array.from({ length: spec.days }, (_, i) => {
      const date = today - i * day
      const label = new Date(date).toISOString().slice(0, 10)
      const midnight = date + (dateKey(date + 5 * 3600000) === label ? 5 : 6) * 3600000
      return { midnight, label }
    })
    first = String(dates[dates.length - 1].midnight)
    period = (ms) => {
      if (ms === now) return `date('${dates[0].label}'${week})`
      if (ms === "(" + first + ")") return `date('${dates[dates.length - 1].label}'${week})`
      return `date(CASE ${dates.map((d) => "WHEN " + ms + ">=" + d.midnight + " THEN '" + d.label + "'").join(" ")} END${week})`
    }
  }
  // Prefix compiler-owned CTE names to avoid shadowing a selected table.
  const data = `WITH _filtered AS (
    SELECT user_id, event, timestamp, ${series} AS series, ${period("timestamp")} AS bucket
    FROM "${spec.source ?? "events"}"
    WHERE ${spec.allHistory ? "" : "timestamp >= " + first + " AND "}timestamp <= ${now}
      AND event IN (${events.join(", ")})
      ${spec.kind === "trend" && spec.measure === "events" ? "" : "AND user_id IS NOT NULL AND user_id <> ''"}
      ${filters.join("\n      ")}
  )`

  if (spec.kind === "trend")
    return `${data}, ${offsets},
  _buckets AS (
    SELECT date(${period(now)}, '-'||(n * ${step})||' days') AS bucket
    FROM _offsets WHERE n * ${step} <= julianday(${period(now)}) - julianday(${period(`(${first})`)})
  ),
  _groupset AS (${by ? "SELECT DISTINCT series FROM _filtered" : "SELECT '' AS series"}),
  _totals AS (
    SELECT bucket, series, count(${spec.measure === "events" ? "*" : "DISTINCT user_id"}) AS total
    FROM _filtered GROUP BY bucket, series
  )
  SELECT bucket AS label, ${projection}coalesce(total,0) AS value
  FROM _buckets CROSS JOIN _groupset LEFT JOIN _totals USING(bucket,series)
  ORDER BY bucket, series`

  // One first entry per person in the selected window, including the entry's
  // breakdown. Break ties consistently even when events have the same timestamp.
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
      SELECT p.user_id, p.series, p.started, min(e.timestamp) AS reached
      FROM _stage${i} p JOIN _filtered e ON e.user_id = p.user_id
      WHERE e.event = ${event} AND e.timestamp > p.reached AND e.timestamp <= p.started + ${window}
      GROUP BY p.user_id, p.series, p.started
    )`,
    )
    const duplicate = new Set(events).size < events.length
    const counts = events.map((event, i) => {
      const label = duplicate ? `'${i + 1}. '||${event}` : event
      return `SELECT ${i + 1} AS step, ${label} AS label, g.series, count(s.user_id) AS value
      FROM _groupset g LEFT JOIN _stage${i} s ON s.series = g.series GROUP BY g.series`
    })
    return `${entries},
    _groupset AS (${by ? "SELECT DISTINCT series FROM _entrants" : "SELECT '' AS series"}),
    _stage0 AS (SELECT user_id, series, started, started AS reached FROM _entrants),
    ${stages.join(",\n    ")}
    SELECT label, ${projection}value FROM (
      ${counts.join("\n      UNION ALL ")}
    ) ORDER BY step, series`
  }

  // Exact-period retention. Somebody entering yesterday is not yet eligible
  // to be counted for day 1 until today has finished. Group first so that the
  // denominator work scales with the number of dates, not users times dates.
  return `${entries}, ${offsets},
  _cohorts AS (
    SELECT series, (julianday(${period(now)}) - julianday(bucket)) / ${step} AS age, count(*) AS people
    FROM _entrants GROUP BY series, bucket
  ),
  _eligible AS (
    SELECT series, n, sum(people) AS eligible FROM _cohorts JOIN _offsets ON n > 0 AND n < age GROUP BY series, n
  ),
  _returns AS (
    SELECT p.series, (julianday(e.bucket) - julianday(p.bucket)) / ${step} AS n, count(DISTINCT p.user_id) AS retained
    FROM _entrants p JOIN _filtered e ON e.user_id = p.user_id
    WHERE e.event = ${events[1]} AND e.bucket > p.bucket AND e.bucket < ${period(now)}
    GROUP BY p.series, n
  )
  SELECT '${step === 7 ? "Week" : "Day"} '||n AS label, ${projection}round(100.0*coalesce(retained,0)/eligible,2) AS value,
    coalesce(retained,0) AS retained, eligible
  FROM _eligible LEFT JOIN _returns USING(n,series) ORDER BY n, series`
}
