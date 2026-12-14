# Migrate a report with Studio

Follow the [local setup](../README.md#run-locally) and run `npm run dev`. Open the console URL, sign in to **pilot** with your local admin token and choose **Studio → Dashboards**. The [demo definitions](../apps/flags/examples/studio.ts) use synthetic events, imported rows and the same versioned queries served through the API. The pilot persists across restarts. The counts below describe the initial seed.

## Series Analytics

The **Series Analytics** dashboard reads four queries. Choose **Sunrise**, **Evening** or **Upcoming** and apply the selection once. The listener tiles receive a series ID and the resource tile receives the matching path. Monthly listener counts are five, one and zero respectively. In **Queries**, open a saved revision to inspect a single parameterized report.

| Query | Parameter | Expected output |
| --- | --- | --- |
| `series_analytics_unique_monthly_listeners` | `series_id = sunrise` | 5 distinct listeners across 31 Chicago dates including today |
| `series_analytics_unique_daily_listeners` | `series_id = sunrise` | 8 dates including zero days |
| `series_analytics_weekly_active_listeners` | `series_id = sunrise` | Distinct people per Sunday week across the same 31 dates, including partial weeks |
| `series_analytics_related_resource_clicks` | `pathname = /sunrise` | 8 daily counts of distinct visitors, excluding internal and local traffic |

The listener reports share the `listener_snapshot` model. Its 15-minute refresh reads raw `listener_blended` activity and content metadata. The two models use four source tables.

1. `listener_observations` represents R2. The latest non-null value of each field wins per listen ID. Export creation times as UTC strings with fixed fractional precision. Export unsigned extraction sequences as decimal text without leading zeros so that even large counters compare exactly. Batch ID breaks remaining ties.
2. `listener_warehouse` represents SQL Server. An R2 observation with the same ID takes precedence even if its occurrence falls outside the lookback. `listener_mixpanel` supplies historical events.
3. The model keeps records from midnight UTC 32 days ago, groups by user, episode and UTC date, and retains the earliest timestamp and highest progress. It joins `listener_content` on episode ID for the series metadata. The dashboard counts people from those rows separately for each window. Summing daily counts would double-count returning listeners.

For resource clicks, send the `Related Resource Clicked` event with `$pathname`, `$host` and a boolean `is_internal` marker. Compute that marker upstream from your exclusion policy. The demo matches the complete pathname and complete IDs in the JSON series array, ignoring ASCII letter case. Pass canonical values from the server after checking station access. Keep each version key on the server. A query key allows its holder to supply any valid parameter for that revision.

### Call a report from an application

Open the saved query and choose **Endpoint** to obtain its URL, request shape and version key. After building and installing the [server SDK](../README.md#instrument-a-feature), a server can read the monthly result as follows.

```ts
import { createQueryClient } from "@waystone/server"

const monthly = createQueryClient({
  origin: process.env.WAYSTONE_ORIGIN!,
  environment: "pilot",
  name: "series_analytics_unique_monthly_listeners",
  version: 1,
  key: process.env.WAYSTONE_MONTHLY_KEY!,
  params: { series_id: "text" },
  decode: ({ value }) => {
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
      throw Error("Expected a listener count")
    return value
  },
})
const report = await monthly({ series_id: "sunrise" })
if (report.truncated || report.rows.length !== 1) throw Error("Expected one row")
console.log(report.rows[0], report.dataAt)
```

`dataAt` describes the local tables the query read. Check upstream data completeness independently. A new materialization over a stale import can still have a recent timestamp.

## Year in Review

Open **Year in Review** to see the synthetic launch dashboard. Three reports follow the saved reference recap definitions.

- **Completion** requires an ordered **Year in Review Opened → Started → Completed** journey within one hour. Every stage must carry year 2026 and host `app.example.com`. The visual funnel uses all available history. Eight people opened the recap, six started and four finished.
- **Listening in the next seven days** uses the first start per positive, verified member account. People with a completion in the first hour form one cohort. Follow-up includes a positive-progress listen at or after the first hour and before the end of the next seven days. Both cohorts require a full window by the latest Chicago midnight. The example has four of four listeners among completers and one of two among noncompleters. Replace `member_people` with your verified mapping from resolved event IDs to member account IDs. Normalize raw listening IDs to the same keys in `listener_blended`. Daily summaries lose information about the first and last hours.
- **Recap-attributed checkout** matches tagged payment callbacks to clicks by person, with five minutes for upgrades and one hour for gifts. Upgrade recipients must have started the recap. Each matched gift callback contributes its quantity once. Missing tagged callbacks produce nulls and an explicit coverage message. The example has six participants, one upgrade and one gift checkout for three gifts.

In **Where recap viewers went next**, switch to **Matrix** and select the transition from **Year in Review Completed** to **Year in Review Gift Clicked**. One person made that transition. In **The first five steps of each recap journey**, select **Year in Review Opened**. Two of the eight journeys ended there. Select **People** to inspect those two records. The [chart guide](chart-design.md#paths-and-transition-matrices) explains how the two reports count repeated events.

The other tiles demonstrate a by-plan trend, exact-day retention, a completion trend, listener overlap and a funnel by listening frequency. The example's first-day retention is 62.5% and four of five Sunrise listeners completed a recap. The demo also publishes `recap_completed` as a versioned metric with the year and host filters and a rolling ten-day window.

The saved definitions were read without executing production queries. Compare real results at matched cutoffs before switching. Check the local history horizon, association of native account IDs, daylight-saving boundaries, repeated funnel entrants and callback coverage.

Run `recurring_listeners` with `series_id = sunrise` in **Queries** to see the two listeners active on multiple dates. **Freeze audience** creates a static membership version from the `user_id` column. Target the resulting reference in a flag or experiment. Later refreshes cannot move people into or out of that version.

### Visual report definitions

The [compiler](../apps/flags/src/core/insights.ts) reads the environment's `events` table by default. Choose another source to chart a warehouse table or materialized model. Each row should provide `user_id` and `event` as text, `timestamp` as integer Unix milliseconds, and `properties` as a JSON object encoded as text. Published queries keep the model version they used. Refreshing the model updates the rows for that version. Only native event trends without filters or breakdowns can supply a binary outcome rule.

The 1–90 day window includes today through query time. Select `UTC` or `America/Chicago` with `timezone`. Setting `allHistory: true` on a funnel uses all available history. Weeks begin on Sunday. The optional API field `asOf` fixes the evaluation instant in epoch milliseconds within available history. Up to five filters apply to every event. They compare top-level JSON properties as text. For example, boolean true and the string `"true"` both match `true`. A dot inside a property name is literal.

- **Trends** count events or distinct user IDs per bucket and breakdown. A person can appear in several breakdowns if their property changed.
- **Funnels** count each person once from their first qualifying entry. Each following step must occur strictly later than the preceding one and within the configured hours from entry. A later entry cannot restart the clock.
- **Retention** counts a person at most once per exact later period. The denominator includes only people whose entire follow-up period has elapsed. A point with no eligible people is omitted.

Funnels and retention use the entry event's breakdown. Both use the selected lookback for every step. Query caching can delay a change until refresh or expiry.

## Before switching a live report

The [migration tests](../apps/flags/test/insight-migration.test.ts) use synthetic Fieldwork cases covering both daylight-saving transitions, overlapping sources, partial weeks and exact distinct counts. The Chicago SQL implements modern US rules from 2007 onward. Recheck these rules before using it for older dates or after policy changes.

In a separate staging environment, configure [bounded exports](sources.md) using the source columns from the demo. Compare both providers at matching cutoffs for the same authorized stations. Check per-day and per-week values, empty periods, exclusions, identity mapping, incomplete dates, cold and cached latency, and refresh failures. Keep the existing provider available until those checks pass. The local cases establish report behavior on known inputs. They do not establish production parity or capacity.

### Compare captured Series Analytics responses offline

Run `npm run compare:reports -- posthog.json waystone.json` against two local files. The comparator reads aggregate JSON only. It makes no network requests and needs no credentials. Keep the files outside version control.

Each file contains `{"asOf":1793620800000,"reports":{}}` with **all four query names** from the table above as keys inside `reports`. Set the same cutoff in Unix milliseconds in both files. For each report include the exact request parameters in `values` and the unmodified JSON response in `response`. Use the same published station on both sides and the same `series_id` for all three listener reports.

A PostHog monthly report entry looks like this.

```json
{
  "values": {"series_id":"sunrise"},
  "executedAt": 1793620799000,
  "dataAt": 1793620500000,
  "response": {"columns":["value"],"results":[[5]],"hasMore":false}
}
```

Record the actual execution and underlying refresh times in milliseconds for PostHog. Use the last successful listener snapshot for the listener reports. The reader also accepts named rows, a single trend with `days` and `data`, and an `aggregated_value` total. Supply bucket dates as `YYYY-MM-DD`.

The corresponding Waystone entry uses the raw query response, before any SDK row decoding.

```json
{
  "values": {"series_id":"sunrise"},
  "response": {
    "version":1, "columns":["value"], "rows":[{"value":5}],
    "executedAt":1793620799000, "dataAt":1793620500000,
    "cached":false, "truncated":false, "stale":false
  }
}
```

The [test fixture](../scripts/compare-reports.test.mjs) builds both complete files. The comparison uses the supplied cutoff so archived captures can be checked again. It requires same-day Chicago executions and accepts data up to 20 minutes old for listeners or 30 minutes for clicks. Use a common source snapshot, especially for the current date and week.

Exit `0` means all counts and expected periods matched. Exit `1` prints the differences, including missing dates (a JSON null) and unexpected buckets. Exit `2` indicates invalid input, such as a stale or truncated response, duplicate dates, mismatched parameters or missing reports. The app must still authorize the station and verify that the chosen pathname belongs to it.
