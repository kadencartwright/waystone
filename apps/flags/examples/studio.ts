import type { Columns, QuerySpec, Row, StudioWrite, Values } from "@waystone/core/studio"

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
      name: "member_people",
      columns: { user_id: "TEXT", member_user_id: "INTEGER" },
      rows: Array.from({ length: 8 }, (_, i) => ({ user_id: "member-" + i, member_user_id: i + 1 })),
    },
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
    const properties = { plan: i % 2 ? "Plus" : "Free", year: 2026, $host: appHost }
    const timestamp = noon(now) - 9 * DAY
    events.push({ user_id, properties, event: "Year in Review Opened", timestamp })
    if (i < 6)
      events.push({ user_id, properties, event: "Year in Review Started", timestamp: timestamp + 1000 })
    if (i < 4)
      events.push({ user_id, properties, event: "Year in Review Completed", timestamp: timestamp + 2000 })
    if (i < 5)
      events.push({ user_id, properties, event: "Year in Review Started", timestamp: timestamp + DAY })
    if (i < 2)
      events.push({ user_id, properties, event: "Year in Review Started", timestamp: timestamp + 3 * DAY })
    if (i < 2) {
      const gift = i === 1
      events.push({
        user_id,
        properties,
        event: gift ? "Year in Review Gift Clicked" : "Year in Review Upgrade Clicked",
        timestamp: timestamp + 3000,
      })
      events.push({
        user_id,
        properties: { $host: appHost, source: "year-in-review", ...(gift ? { quantity: 3 } : {}) },
        event: gift ? "Gift Checkout Completed" : "Plus Checkout Completed",
        timestamp: timestamp + 63000,
      })
    }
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

const listenerBlended = `WITH current_r2 AS (
  SELECT DISTINCT listen_id, ${latest.join(",\n    ")} FROM listener_observations
)
  SELECT listen_id,user_id,content_id,occurred_ms,progress FROM current_r2
  UNION ALL SELECT listen_id,user_id,content_id,occurred_ms,progress FROM listener_mixpanel
  UNION ALL SELECT listen_id,user_id,content_id,occurred_ms,progress FROM listener_warehouse w
    WHERE NOT EXISTS (SELECT 1 FROM current_r2 r WHERE w.listen_id = r.listen_id)`

const listenerSnapshot = `WITH ranked AS (
  SELECT *, min(occurred_ms) OVER day_window AS first_ms,
    row_number() OVER (day_window ORDER BY progress DESC, listen_id) AS best
  FROM listener_blended
  WHERE occurred_ms >= unixepoch('now','start of day','-32 days') * 1000
  WINDOW day_window AS (PARTITION BY user_id,content_id,date(occurred_ms/1000,'unixepoch'))
)
SELECT r.user_id, r.content_id, r.listen_id, r.progress, r.first_ms AS occurred_ms,
  ${chicagoDay("r.first_ms/1000")} AS day, c.title, c.series
FROM ranked r LEFT JOIN listener_content c ON r.content_id=c.content_id
WHERE r.best=1`

const listeners = `SELECT user_id, day FROM listener_snapshot
  WHERE EXISTS (SELECT 1 FROM json_each(series) WHERE value=:series_id COLLATE NOCASE) AND length(trim(:series_id)) > 0`

// Normalize identity upstream. Use an internal-traffic marker instead of sending staff emails.
const clicks = `SELECT user_id, ${chicagoDay("timestamp/1000")} AS day FROM events
  WHERE event='Related Resource Clicked'
    AND json_extract(properties,'$."$pathname"')=:pathname COLLATE NOCASE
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

const appHost = "app.example.com"
const hostFilter = `json_extract(properties,'$."$host"')='${appHost}'`
const yearFilter = `CAST(json_extract(properties,'$.year') AS TEXT)='2026'`
const appHostFilters = [
  { property: "year", value: "2026" },
  { property: "$host", value: appHost },
]
const stages = ["Year in Review Opened", "Year in Review Started", "Year in Review Completed"]

// Use the local date's midnight offset, even on a clock-change Sunday. This
// cutoff deliberately excludes cohorts whose final follow-up day is incomplete.
const midnight = `SELECT (unixepoch(d) +
    CASE WHEN d>date(strftime('%Y-03-08',d),'weekday 0')
       AND d<=date(strftime('%Y-11-01',d),'weekday 0') THEN 18000 ELSE 21600 END) * 1000 AS cutoff
  FROM (SELECT ${today} AS d)`

// The input is raw listening activity, before any
// content/day rollup, joined through verified positive member account IDs.
const followup = `WITH starts AS (
  SELECT p.member_user_id, e.event, e.timestamp FROM events e
  JOIN member_people p ON p.user_id=e.user_id AND p.member_user_id>0
  WHERE ${hostFilter} AND ${yearFilter}
    AND event IN ('Year in Review Started','Year in Review Completed')
), first_start AS (
  SELECT member_user_id, min(timestamp) AS opening FROM starts
  WHERE event='Year in Review Started' GROUP BY member_user_id
), maturity AS (${midnight}), mature AS (
  SELECT f.member_user_id, opening+3600000 AS begin_ms, opening+608400000 AS end_ms,
    CASE WHEN EXISTS (SELECT 1 FROM starts c WHERE c.member_user_id=f.member_user_id
      AND c.event='Year in Review Completed' AND c.timestamp BETWEEN opening AND opening+3600000)
      THEN 'Completed within one hour' ELSE 'Did not complete within one hour' END AS Cohort
  FROM first_start f, maturity WHERE opening+608400000<=cutoff
), listens AS (
  SELECT p.member_user_id,l.occurred_ms FROM listener_blended l
  JOIN member_people p ON p.user_id=l.user_id WHERE l.progress>0
), counts AS (
  SELECT Cohort, count(DISTINCT m.member_user_id) AS Mature_participants,
    count(DISTINCT l.member_user_id) AS Listened
  FROM mature m LEFT JOIN listens l ON m.member_user_id=l.member_user_id
    AND l.occurred_ms>=m.begin_ms AND l.occurred_ms<m.end_ms
  GROUP BY Cohort
)
SELECT *, round(100.0*Listened/nullif(Mature_participants,0),1) AS Listened_pct FROM counts ORDER BY Cohort`

// EXISTS credits a tagged callback once even when it
// follows several clicks. A missing callback stream is distinct from zero sales.
const checkout = `WITH checkpoints AS (
  SELECT event,user_id,timestamp,CAST(json_extract(properties,'$.quantity') AS TEXT) AS quantity
  FROM events WHERE ${hostFilter} AND (
    (event IN ('Year in Review Started','Year in Review Upgrade Clicked','Year in Review Gift Clicked') AND ${yearFilter})
    OR (event IN ('Plus Checkout Completed','Gift Checkout Completed') AND json_extract(properties,'$.source')='year-in-review')
  )
), participants AS (
  SELECT DISTINCT user_id FROM checkpoints WHERE event='Year in Review Started'
), matched AS (
  SELECT paid.*, CASE WHEN paid.event='Plus Checkout Completed' THEN
    EXISTS(SELECT 1 FROM participants p WHERE p.user_id=paid.user_id)
    AND EXISTS(SELECT 1 FROM checkpoints c WHERE c.user_id=paid.user_id AND c.event='Year in Review Upgrade Clicked'
      AND paid.timestamp BETWEEN c.timestamp AND c.timestamp+300000)
    ELSE EXISTS(SELECT 1 FROM checkpoints c WHERE c.user_id=paid.user_id AND c.event='Year in Review Gift Clicked'
      AND paid.timestamp BETWEEN c.timestamp AND c.timestamp+3600000) END AS credited
  FROM checkpoints paid WHERE event IN ('Plus Checkout Completed','Gift Checkout Completed')
), totals AS (
  SELECT (SELECT count(*) FROM participants) AS Participants,
    count(*) FILTER (WHERE event='Plus Checkout Completed') AS upgrade_tags,
    count(*) FILTER (WHERE event='Gift Checkout Completed') AS gift_tags,
    count(DISTINCT user_id) FILTER (WHERE event='Plus Checkout Completed' AND credited) AS upgrades,
    count(*) FILTER (WHERE event='Gift Checkout Completed' AND credited) AS gifts,
    sum(CASE WHEN event='Gift Checkout Completed' AND credited AND quantity NOT GLOB '*[^0-9]*'
        THEN CAST(quantity AS INTEGER) ELSE 0 END) AS purchased
  FROM matched
)
SELECT Participants,
  CASE WHEN upgrade_tags>0 THEN upgrades END AS Upgraded,
  CASE WHEN upgrade_tags>0 THEN round(100.0*upgrades/nullif(Participants,0),2) END AS Upgrade_rate_pct,
  CASE WHEN gift_tags>0 THEN gifts END AS Gift_checkouts,
  CASE WHEN gift_tags>0 THEN purchased END AS Gifts_purchased,
  CASE WHEN upgrade_tags=0 THEN 'No Recap-tagged upgrade completions received'
    ELSE 'Recap-tagged upgrade completions received' END AS Upgrade_coverage,
  CASE WHEN gift_tags=0 THEN 'No Recap-tagged gift completions received'
    ELSE 'Recap-tagged gift completions received' END AS Gift_coverage
FROM totals`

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
WHERE e.event IN ('Year in Review Opened','Year in Review Started','Year in Review Completed')
  AND ${hostFilter} AND ${yearFilter}`

const pathEvents = [...stages, "Year in Review Gift Clicked", "Year in Review Upgrade Clicked"]
const yearReports: QuerySpec[] = [
  {
    name: "recap_trend",
    title: "Year in Review opens by plan",
    params: {},
    chart: "line",
    ttlSeconds: 60,
    insight: {
      kind: "trend",
      timezone: "America/Chicago",
      filters: appHostFilters,
      events: ["Year in Review Opened"],
      days: 10,
      measure: "people",
      breakdown: "plan",
    },
  },
  {
    name: "recap_funnel",
    title: "Year in Review completion within one hour",
    params: {},
    chart: "funnel",
    ttlSeconds: 60,
    insight: {
      kind: "funnel",
      events: stages,
      timezone: "America/Chicago",
      allHistory: true,
      filters: appHostFilters,
      days: 10,
      windowHours: 1,
    },
  },
  {
    name: "recap_retention",
    format: "percent",
    title: "Viewers who started again on a later day (%)",
    params: {},
    chart: "line",
    ttlSeconds: 60,
    insight: {
      kind: "retention",
      timezone: "America/Chicago",
      filters: appHostFilters,
      events: ["Year in Review Opened", "Year in Review Started"],
      days: 10,
      interval: "day",
    },
  },
  {
    name: "recap_completions",
    title: "People completing a recap",
    params: {},
    chart: "bar",
    ttlSeconds: 60,
    insight: {
      kind: "trend",
      timezone: "America/Chicago",
      filters: appHostFilters,
      events: ["Year in Review Completed"],
      days: 10,
      measure: "people",
    },
  },
  {
    name: "recap_listener_overlap",
    format: "percent",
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
        WHERE event='Year in Review Completed' AND ${hostFilter} AND ${yearFilter}
          AND timestamp BETWEEN unixepoch('now','start of day','-9 days')*1000 AND unixepoch('now','subsec')*1000
      )
      SELECT round(100.0 * count(c.user_id) / nullif(count(*),0),2) AS value
      FROM audience a LEFT JOIN completers c ON a.user_id=c.user_id`,
  },
  {
    name: "recap_by_listener",
    title: "Recap funnel by listening frequency",
    params: {},
    chart: "funnel",
    ttlSeconds: 60,
    insight: {
      kind: "funnel",
      source: "recap_events",
      events: stages,
      timezone: "America/Chicago",
      allHistory: true,
      filters: appHostFilters,
      breakdown: "listening",
      days: 10,
      windowHours: 1,
    },
  },
  {
    name: "recap_listening_followup",
    title: "Listening in the next seven days",
    chart: "table",
    params: {},
    ttlSeconds: 60,
    sql: followup,
  },
  {
    name: "recap_checkout",
    title: "Recap-attributed checkout",
    chart: "table",
    params: {},
    ttlSeconds: 60,
    sql: checkout,
  },
  {
    name: "recap_flow",
    title: "Where recap viewers went next",
    params: {},
    chart: "flow",
    ttlSeconds: 60,
    insight: {
      kind: "paths",
      events: pathEvents,
      filters: appHostFilters,
      days: 10,
      timezone: "America/Chicago",
    },
  },
  {
    name: "recap_journeys",
    title: "The first five steps of each recap journey",
    params: {},
    chart: "journey",
    ttlSeconds: 60,
    insight: {
      kind: "paths",
      pathView: "journeys",
      events: pathEvents,
      filters: appHostFilters,
      days: 10,
      timezone: "America/Chicago",
    },
  },
]

function dashboard(name: string, title: string, queries: QuerySpec[]): StudioWrite {
  const tiles = queries.map(({ name, params, chart, format }) => {
    const values: Values = {}
    if (params.series_id) values.series_id = "sunrise"
    if (params.pathname) values.pathname = "/sunrise"
    return {
      name,
      version: 1,
      chart,
      values,
      ...(format ? { format } : {}),
      ...(chart === "flow" || chart === "journey" ? { width: 12 } : {}),
    }
  })
  if (name === "series_analytics")
    return {
      op: "dashboard",
      expected: 0,
      dashboard: {
        name,
        title,
        description: "Choose a series to update all four reports.",
        variables: [
          {
            key: "series",
            label: "Series",
            type: "text",
            default: "sunrise",
            options: [
              { label: "Sunrise", value: "sunrise", values: { pathname: "/sunrise" } },
              { label: "Evening", value: "evening", values: { pathname: "/evening" } },
              { label: "Upcoming", value: "upcoming", values: { pathname: "/upcoming" } },
            ],
          },
        ],
        tiles: tiles.map((tile) => ({ ...tile, bindings: { [Object.keys(tile.values)[0]]: "series" } })),
      },
    }
  return { op: "dashboard", expected: 0, dashboard: { name, title, tiles } }
}

export function studioDemo(now: number): StudioWrite[] {
  return [
    ...syntheticSources(now),
    { op: "model", name: "listener_blended", everyMinutes: 15, expected: 0, sql: listenerBlended },
    { op: "model", name: "listener_snapshot", everyMinutes: 15, expected: 0, sql: listenerSnapshot },
    { op: "model", name: "recap_events", everyMinutes: 15, expected: 0, sql: recapEvents },
    ...[...seriesReports, recurring, ...yearReports].map((query): StudioWrite => ({
      op: "save",
      expected: 0,
      query,
    })),
    dashboard("series_analytics", "Series Analytics", seriesReports),
    dashboard("year_in_review", "Year in Review", yearReports),
  ]
}
