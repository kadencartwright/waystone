import type { Columns, QuerySpec, Row, StudioWrite, Values } from "../src/core/studio.ts"

const DAY = 86_400_000
const noon = (now: number) => Math.floor(now / DAY) * DAY + DAY / 2
const listenColumns: Columns = {
  listen_id: "TEXT",
  user_id: "TEXT",
  content_id: "TEXT",
  occurred_ms: "INTEGER",
  progress: "REAL",
}

function syntheticSources(now: number): StudioWrite[] {
  const listen = (id: string, person: number, age: number, progress: number, episode = "a") => ({
    listen_id: id,
    user_id: "member-" + person,
    content_id: episode,
    occurred_ms: noon(now) - age * DAY,
    progress,
  })
  const observation = (row: Row, sequence: string) => ({
    ...row,
    created_exact: new Date(now - 1000).toISOString(),
    extraction_sequence: sequence,
    batch_id: "one",
  })
  return [
    {
      op: "import",
      name: "listener_content",
      columns: { content_id: "TEXT", title: "TEXT", series: "TEXT" },
      rows: [
        { content_id: "a", title: "First light", series: '["sunrise"]' },
        { content_id: "b", title: "Daybreak", series: '["sunrise"]' },
        { content_id: "c", title: "Dusk", series: '["evening"]' },
      ],
    },
    {
      op: "import",
      name: "listener_observations",
      columns: { ...listenColumns, created_exact: "TEXT", extraction_sequence: "TEXT", batch_id: "TEXT" },
      rows: [
        observation(listen("one", 6, 1, 20), "9"),
        observation(listen("one", 0, 1, 95), "10"),
        observation(listen("two", 1, 3, 80), "11"),
        observation(listen("three", 2, 5, 40), "12"),
        observation(listen("four", 3, 3, 65, "b"), "13"),
      ],
    },
    {
      op: "import",
      name: "listener_mixpanel",
      columns: listenColumns,
      rows: [listen("five", 0, 17, 40), listen("six", 4, 28, 95), listen("seven", 1, 3, 60)],
    },
    {
      op: "import",
      name: "listener_warehouse",
      columns: listenColumns,
      rows: [
        listen("two", 7, 3, 20), // R2 supersedes this old SQL Server record.
        listen("eight", 1, 2, 70, "b"),
        listen("nine", 0, 3, 85),
        listen("ten", 5, 6, 90, "c"),
        listen("eleven", 0, 6, 50),
      ],
    },
  ]
}

type DemoEvent = {
  user_id: string
  event: string
  timestamp: number
  properties: Record<string, string | number | boolean>
}

// Pass these through capture so the charts exercise the same event path as the application.
export function studioEvents(now: number): DemoEvent[] {
  const events: DemoEvent[] = []
  for (let i = 0; i < 8; i++) {
    const user_id = "member-" + i
    const properties = { plan: i % 2 ? "Plus" : "Free" }
    const timestamp = noon(now) - (7 - (i % 4)) * DAY
    events.push({ user_id, properties, event: "Recap Viewed", timestamp })
    if (i < 6) events.push({ user_id, properties, event: "Recap Opened", timestamp: timestamp + 1000 })
    if (i < 4) events.push({ user_id, properties, event: "Recap Completed", timestamp: timestamp + 2000 })
    if (i < 5) events.push({ user_id, properties, event: "Recap Opened", timestamp: timestamp + DAY })
    if (i < 2) events.push({ user_id, properties, event: "Recap Opened", timestamp: timestamp + 3 * DAY })
    events.push({
      user_id,
      properties: { $pathname: i === 7 ? "/evening" : "/sunrise", $host: "example.test" },
      event: "Related Resource Clicked",
      timestamp: noon(now) - (1 + (i % 3)) * DAY,
    })
  }
  return events
}

// SQLite has no IANA timezone database. Current US Central rules (2007 onwards)
// change at 08:00 UTC on March's second Sunday and 07:00 UTC on November's first.
function chicagoDay(seconds: string) {
  const boundary = (date: string, hours: number) =>
    `unixepoch(strftime('%Y-${date}', ${seconds}, 'unixepoch'), 'weekday 0', '+${hours} hours')`
  return `date(${seconds}, 'unixepoch', CASE
    WHEN ${seconds} >= ${boundary("03-08", 8)} AND ${seconds} < ${boundary("11-01", 7)}
    THEN '-5 hours' ELSE '-6 hours' END)`
}

const today = chicagoDay("unixepoch('now')")
const sequence = Array.from({ length: 31 }, (_, n) => `(${n})`).join(",")

// Each non-null observation field can be newer than the other fields. Canonical
// decimal sequence strings preserve comparisons even above Number.MAX_SAFE_INTEGER.
const latest = ["user_id", "content_id", "occurred_ms", "progress"].map(
  (key) =>
    `first_value(${key}) OVER (PARTITION BY listen_id ORDER BY (${key} IS NULL),
      created_exact DESC, length(extraction_sequence) DESC, extraction_sequence DESC, batch_id DESC) AS ${key}`,
)

const listenerSnapshot = `WITH current_r2 AS (
  SELECT DISTINCT listen_id, ${latest.join(",\n    ")} FROM listener_observations
), blended AS (
  SELECT listen_id,user_id,content_id,occurred_ms,progress FROM current_r2
  UNION ALL SELECT listen_id,user_id,content_id,occurred_ms,progress FROM listener_mixpanel
  UNION ALL SELECT listen_id,user_id,content_id,occurred_ms,progress FROM listener_warehouse w
    WHERE NOT EXISTS (SELECT 1 FROM current_r2 r WHERE w.listen_id = r.listen_id)
), ranked AS (
  SELECT *, min(occurred_ms) OVER day_window AS first_ms,
    row_number() OVER (day_window ORDER BY progress DESC, listen_id) AS best
  FROM blended
  WHERE occurred_ms >= unixepoch('now','start of day','-32 days') * 1000
  WINDOW day_window AS (PARTITION BY user_id,content_id,date(occurred_ms/1000,'unixepoch'))
)
SELECT r.user_id, r.content_id, r.listen_id, r.progress, r.first_ms AS occurred_ms,
  ${chicagoDay("r.first_ms/1000")} AS day, c.title, c.series
FROM ranked r LEFT JOIN listener_content c ON r.content_id=c.content_id
WHERE r.best=1`

const listeners = `SELECT user_id, day FROM listener_snapshot
  WHERE instr(lower(series),lower(:series_id)) > 0 AND length(trim(:series_id)) > 0`

// Normalize identity upstream. Use an internal-traffic marker instead of sending staff emails.
const clicks = `SELECT user_id, ${chicagoDay("timestamp/1000")} AS day FROM events
  WHERE event='Related Resource Clicked'
    AND instr(lower(json_extract(properties,'$."$pathname"')), lower(:pathname)) > 0
    AND length(trim(:pathname)) > 0
    AND coalesce(json_extract(properties,'$.is_internal'),0)=0
    AND coalesce(lower(json_extract(properties,'$."$host"')),'') NOT IN ('localhost','127.0.0.1')
    AND lower(coalesce(json_extract(properties,'$."$host"'),'')) NOT GLOB 'localhost:*'
    AND lower(coalesce(json_extract(properties,'$."$host"'),'')) NOT GLOB '127.0.0.1:*'`

function seriesTrend(source: string, weekly = false) {
  const bucket = (day: string) => (weekly ? `date(${day}, '-6 days','weekday 0')` : day)
  return `WITH offsets(n) AS (VALUES ${sequence}), bounds AS (SELECT ${today} AS last_day),
  days AS (SELECT date(last_day, '-'||n||' days') AS day FROM bounds, offsets WHERE n<=${weekly ? 30 : 7}),
  periods AS (SELECT DISTINCT ${bucket("day")} AS date FROM days),
  data AS (${source}),
  totals AS (
    SELECT ${bucket("day")} AS date, count(DISTINCT user_id) AS value
    FROM data JOIN days USING (day) GROUP BY 1
  )
  SELECT date, coalesce(value,0) AS value FROM periods LEFT JOIN totals USING(date) ORDER BY date`
}

const seriesReports: QuerySpec[] = [
  {
    name: "series_analytics_unique_monthly_listeners",
    title: "Unique listeners · 31 dates",
    params: { series_id: "text" },
    chart: "number",
    ttlSeconds: 900,
    sql: `WITH data AS (${listeners}), bounds AS (SELECT ${today} AS last_day)
      SELECT count(DISTINCT user_id) AS value FROM data, bounds
      WHERE day BETWEEN date(last_day,'-30 days') AND last_day`,
  },
  {
    name: "series_analytics_related_resource_clicks",
    title: "Resource clicks · people per day",
    params: { pathname: "text" },
    chart: "bar",
    ttlSeconds: 1800,
    sql: seriesTrend(clicks),
  },
  {
    name: "series_analytics_weekly_active_listeners",
    title: "Weekly active listeners",
    params: { series_id: "text" },
    chart: "bar",
    ttlSeconds: 900,
    sql: seriesTrend(listeners, true),
  },
  {
    name: "series_analytics_unique_daily_listeners",
    title: "Daily active listeners",
    params: { series_id: "text" },
    chart: "line",
    ttlSeconds: 900,
    sql: seriesTrend(listeners),
  },
]
const recurring: QuerySpec = {
  name: "recurring_listeners",
  title: "Listeners active on multiple dates",
  params: { series_id: "text" },
  chart: "table",
  ttlSeconds: 900,
  sql: `WITH data AS (${listeners}), bounds AS (SELECT ${today} AS last_day)
    SELECT user_id FROM data, bounds WHERE user_id IS NOT NULL AND day BETWEEN date(last_day,'-30 days') AND last_day
    GROUP BY user_id HAVING count(DISTINCT day) >= 2 ORDER BY user_id`,
}

// One row per captured event. Pre-aggregate listeners before joining so a person
// who listened on several dates cannot multiply the number of recap events.
const recapEvents = `WITH listening AS (
  SELECT user_id, count(DISTINCT day) AS dates FROM listener_snapshot
  WHERE day BETWEEN date(${today},'-30 days') AND ${today}
  GROUP BY user_id
)
SELECT e.user_id, e.event, e.timestamp,
  json_set(e.properties,'$.listening',
    CASE WHEN l.dates >= 2 THEN 'Returning' WHEN l.dates = 1 THEN 'Once' ELSE 'No listens' END) AS properties
FROM events e LEFT JOIN listening l ON e.user_id=l.user_id
WHERE e.event IN ('Recap Viewed','Recap Opened','Recap Completed')
  AND e.timestamp >= unixepoch('now','start of day','-9 days')*1000`

const yearReports: QuerySpec[] = [
  {
    name: "recap_trend",
    title: "Recap viewers by plan",
    params: {},
    chart: "line",
    ttlSeconds: 60,
    insight: { kind: "trend", events: ["Recap Viewed"], days: 10, measure: "people", breakdown: "plan" },
  },
  {
    name: "recap_funnel",
    title: "Recap completion within 24 hours",
    params: {},
    chart: "bar",
    ttlSeconds: 60,
    insight: {
      kind: "funnel",
      events: ["Recap Viewed", "Recap Opened", "Recap Completed"],
      days: 10,
      windowHours: 24,
    },
  },
  {
    name: "recap_retention",
    title: "Viewers who returned to open a recap (%)",
    params: {},
    chart: "line",
    ttlSeconds: 60,
    insight: { kind: "retention", events: ["Recap Viewed", "Recap Opened"], days: 10, interval: "day" },
  },
  {
    name: "recap_completions",
    title: "People completing a recap",
    params: {},
    chart: "bar",
    ttlSeconds: 60,
    insight: { kind: "trend", events: ["Recap Completed"], days: 10, measure: "people" },
  },
  {
    name: "recap_listener_overlap",
    title: "Listeners who completed a recap (%)",
    params: { series_id: "text" },
    chart: "number",
    ttlSeconds: 60,
    sql: `WITH data AS (${listeners}), bounds AS (SELECT ${today} AS last_day),
      audience AS (
        SELECT DISTINCT user_id FROM data, bounds
        WHERE user_id IS NOT NULL AND day BETWEEN date(last_day,'-30 days') AND last_day
      ),
      completers AS (
        SELECT DISTINCT user_id FROM events
        WHERE event='Recap Completed'
          AND timestamp BETWEEN unixepoch('now','start of day','-9 days')*1000 AND unixepoch('now','subsec')*1000
      )
      SELECT round(100.0 * count(c.user_id) / nullif(count(*),0),2) AS value
      FROM audience a LEFT JOIN completers c ON a.user_id=c.user_id`,
  },
  {
    name: "recap_by_listener",
    title: "Recap funnel by listening frequency",
    params: {},
    chart: "bar",
    ttlSeconds: 60,
    insight: {
      kind: "funnel",
      source: "recap_events",
      events: ["Recap Viewed", "Recap Opened", "Recap Completed"],
      breakdown: "listening",
      days: 10,
      windowHours: 24,
    },
  },
]

function dashboard(name: string, title: string, queries: QuerySpec[]): StudioWrite {
  const tiles = queries.map(({ name, params, chart }) => {
    const values: Values = {}
    if (params.series_id) values.series_id = "sunrise"
    if (params.pathname) values.pathname = "/sunrise"
    return { name, version: 1, chart, values }
  })
  return { op: "dashboard", expected: 0, dashboard: { name, title, tiles } }
}

export function studioDemo(now: number): StudioWrite[] {
  return [
    ...syntheticSources(now),
    { op: "model", name: "listener_snapshot", everyMinutes: 15, expected: 0, sql: listenerSnapshot },
    { op: "model", name: "recap_events", everyMinutes: 15, expected: 0, sql: recapEvents },
    ...[...seriesReports, recurring, ...yearReports].map((query): StudioWrite => ({
      op: "save",
      expected: 0,
      query,
    })),
    dashboard("series_analytics", "Series Analytics · Sunrise", seriesReports),
    dashboard("year_in_review", "Year in Review", yearReports),
  ]
}
