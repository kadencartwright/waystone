# Waystone Studio

Start the [local Alchemy stack](../README.md#run-locally) with `npm run dev`, open the console URL and sign in to **pilot** using the saved local admin token. Choose **Studio → Dashboards**. The [report walkthrough](examples.md) covers the four listener queries, a recap funnel and retention, and an offline comparison with PostHog responses.

## From a question to a release

1. Open **Queries** in the [local pilot](iceberg.md#run-iceberg-locally) or a [connected environment](iceberg.md#query-existing-iceberg-tables). Start a new **Iceberg** query. Run the SQL below. Declare `event_name` as text and set it to `Year in Review Completed`. The demo returns four synthetic people. Save the query with a short cache lifetime.
2. Choose **Freeze audience**, give it an unused key and use the returned version in flag targeting. Waystone reruns the saved query with the current inputs. A complete result with a `user_id` column and up to 1,000 rows can become a static audience. Stale or truncated results cannot. Later data changes leave that membership intact.
3. In **Insights**, create a people trend for the same event on `events`. Save it, then choose **Use in experiment**. In **Event catalog**, map the new versioned rule to an outcome in a draft experiment and review the design before publishing. Only unfiltered single-event people trends without a breakdown map to binary outcomes. The experiment defines its own exposure, attribution and maturity windows.
4. Add the saved trend to a dashboard. Share its link with an authenticated teammate. The tile keeps its query revision, parameters and chart type. Saving a newer query leaves the existing dashboard and application endpoint on their prior revision.

```sql
SELECT DISTINCT user_id
FROM events
WHERE event = :event_name AND user_id IS NOT NULL
ORDER BY user_id
```

## Query the warehouse

New SQL drafts use **Iceberg**. Choose **Browse tables** to see the names and types for the current environment. Run with **Preview** or Ctrl/⌘ + Enter. Give the results `label`, numeric `value` and optionally `series` columns to switch between charts. A disconnected environment shows setup instructions and keeps execution disabled. A failed warehouse request reports an error.

Open an existing local SQL revision and choose **Use Iceberg** to try its SQL and parameter values against the warehouse. Check the table names and [supported SQL](iceberg.md#query-existing-iceberg-tables), then compare results before publishing. Existing dashboards and endpoint keys retain their original version. Local imports and materialized models remain available through **Warehouse → Local SQLite**.

## Visual insights and charts

In **Studio → Insights**, select `events` or a local table or model with `event`, `user_id`, `timestamp` in milliseconds and JSON `properties`. Choose 1–90 calendar days, optionally pin the cutoff with **Through (UTC)** and choose daily or Sunday-start weekly buckets. Group by up to two top-level properties. Match all or any of five property filters. Dashboard filters apply in addition to this group. **Doesn’t equal** and **Doesn’t contain** include missing and null properties. Add **Is set** with **Match all** to restrict results to known values.

- **Trend** compares up to six events. For example, set A to visits and B to signups, then enter `100 * B / A` to compare their counts. A zero denominator leaves a gap. **Previous period** aligns the preceding calendar dates with the selected dates. Check source retention before comparing long windows.
- **Funnel** follows each person from their first entry through two to five ordered steps within one conversion window. Compare counts, conversion from entry, losses before each step or final conversion by entry date. **Retention** shows return rates as a curve or cohort grid. Choose exact-period returns or count returns on or after each period. A person counts at most once per period. Unfinished periods are excluded.
- **Paths** counts consecutive transitions among selected events per person. When the source has a `session_id`, choose whether to connect events across sessions or only within the same recorded session. The latter excludes events without a session ID. **Stickiness** counts active periods per person. **Lifecycle** classifies new, returning, resurrected and dormant people using available source history. Dormancy counts only the first complete inactive day or week. The current period has no dormant count until it closes in the reporting time zone. Expired history can make a returning person appear new.

Choose **Consecutive event pairs** for a flow or transition matrix. Choose **Journeys** to explore the first five observed events in order. The [chart guide](chart-design.md) explains the denominators, missing values and drill-down behavior for each display.

Choose **Preview** and switch displays or units without rerunning the query. Percent formatting expects 25 for 25%. Durations use seconds. Cumulative lines sum the displayed buckets, so repeat visitors can count more than once. Charts fall back to tables for ambiguous data, more than 366 labels or more than 24 series (120 for heatmaps). Check for truncation at 1,000 rows, particularly on cohort grids.

On local dashboard insights, admins can select a point or open **View data → People** to inspect contributing IDs. Formula and cumulative charts have no point-level people list. Anonymous events can contribute to event counts without supplying an ID.

## Build and share a dashboard

Add a saved report to an existing board or create a new one in **Studio → Dashboards**. Drag tiles or use their move controls. Resize on the 12-column grid, group tiles into sections or tabs, and add Markdown notes, HTTPS images or an experiment activity table. The activity table summarizes facts. Use the experiment report for authoritative inference.

A board can have 100 tiles within the Studio request limit. Large boards defer offscreen work. Expand the sections you want and choose **Load all** before exporting a large view. CSV downloads the returned rows. PNG captures the current layout and may omit external images whose hosts block cross-origin access. Print uses the browser's print or PDF settings.

- **Controls** apply dates and intervals to visual reports. Admins can select property filters, breakdowns and a pinned local metric membership cohort. Tile overrides win. SQL and registered Basin reports show skipped visual controls. Use typed variable bindings for these queries. A choice can map to different values for different parameters, as in [Series Analytics](examples.md#series-analytics).
- **Access** defaults to team visibility for newly authored boards. A private board is visible to admins and invited viewers or layout editors. Editors can arrange or remove existing tiles and edit notes. They cannot replace queries, change bindings or grant access. Deployment owners alone can combine reports across environments. Those boards are excluded from external sharing and delivery.
- **Reuse** a template or duplicate a dashboard to create an independent private copy. Saving creates a new revision. Restoring a layout keeps current access and creates another revision. Prior layouts refer to pinned query definitions and run against available data. Archive single boards or a selection to remove them from active use.
- **External links** show the current saved view to anyone with the link and optional password. Set an expiry when appropriate. The link token stays in the browser fragment and is sent as a bearer credential to the shared reader. Sharing exposes the complete saved results, including any identifiers. Editing, archiving, revoking or replacing the link invalidates it. Already downloaded data remains with recipients.
- **Automation** uses [scheduled summaries and alerts](dashboard-delivery.md) and [reviewed MCP writes](mcp.md). Schedules pin revisions. Check your delivery settings after each edit.

## Shared metrics

Open **Studio → Metrics**. Define the people who performed an event during a rolling window and optionally filter by event source and typed property values. For SQL membership, return a `user_id` column. The default is interactive Iceberg SQL. You can also choose a registered [Iceberg membership query](iceberg.md) or local SQLite. Both generated queries use the selected source. Publishing atomically creates two immutable query revisions. **Count** opens the number of distinct people and **Members** opens the deduplicated IDs. Each has a dashboard tile and an independently scoped endpoint. Members can feed a frozen audience.

The [server SDK](../apps/flags/src/core/metrics.ts) exposes `metricQueries({key, revision})` and `metricBinding(metric)`. In Studio choose a mapped binary draft experiment and **Pin as primary**. For an event metric the draft records the exact event rule and metric revision. Release validation rechecks the source, filters and window. A report looks back from query time. The experiment measures forward from exposure or activation. SQL membership defines eligibility and exploratory reports. Only verified capture events drive prospective experiment credit. See [Alchemy declarations](../apps/flags/docs/alchemy.md#versioned-studio-metrics).

## Data and freshness

- The flags Worker projects its SDK captures into `events` and accepted release, exposure and outcome records into `experiment_facts`. Join event references on both source and UUID. A later [identity refresh](sources.md) can change current people counts. The D1 experiment report remains authoritative for attribution.
- **Warehouse** shows schemas, refresh status and model SQL. Import a JSON array with typed columns or configure [scheduled exports and Basin readers](sources.md). The Iceberg editor reads direct collector traffic once it reaches the catalog. Local visual reports need an explicit source for that traffic. A manual import replaces a table atomically. A schema change requires a new name.
- A model materializes a read-only query when saved. It refreshes every 5–1,440 minutes. Each definition pins the upstream model revisions it uses. Older revisions continue refreshing for existing consumers. A failed refresh keeps the last successful rows and marks dependent results stale. After recovery refresh the source and then its dependent models in order.
- Local SQLite snapshots and models have a 10,000-row and 40-column limit. Import requests can be at most 3 MiB. The built-in event and fact streams retain 90 days. Schedule, retention and capacity considerations are in the [deployment guide](deploy.md).
- Local SQL uses one SQLite `SELECT` or `WITH` statement without semicolons or comments. Bind up to 16 named parameters of type `text`, `number` or `boolean`. Give calculated columns explicit aliases. Reports return up to 1,000 rows and 64 columns. A result above 512 KiB fails. The optional cache lifetime is 0–86,400 seconds. A refresh of a directly referenced table or model invalidates its cached results.

- A projection checkpoint records which queue rows reached Studio. A pending capture or a changed model input marks affected results stale. Manual refresh and audience freezing each use the highest committed queue ID at the start of that operation. A concurrent capture waits for the next refresh. Rows already pending at the cutoff still cause HTTP 409 when the refresh budget runs out or the freeze would publish incomplete membership. Drain again before publishing a dependent audience. Rebuild Studio audiences created before the proof migration when using them for a new release.
- Visual reports accept UTC or America/Chicago dates. Funnels can read all retained history for the selected source. A reporting window cannot restore expired local events.

## Access and API

Authenticate with a bearer credential over HTTPS. The environment path selects a local analytics database and the project scope for Iceberg. Owners and admins can inspect tables, write SQL, manage sources by name, publish dashboards and create endpoints. Other team members can see permitted dashboards, adjust dates and choose enumerated options. SQL, fixed input values and option mappings remain server-side. Review every tile's output before publishing it to the team.

| Request | Purpose |
| --- | --- |
| `GET /v1/pilot/studio` | List the caller's catalog and current dashboards. |
| `POST /v1/pilot/studio` | Submit a [Studio action](../apps/flags/src/core/studio.ts). Use `expected: 0` for the first model, query or dashboard revision. Send the current revision for an edit. A conflicting edit returns HTTP 409. |
| `POST /v1/pilot/queries/{name}` | Run one saved revision using a server-side query key and a JSON body containing `version` and `values`. |

For example, send this request body to the Studio route to inspect the first listener card in the local source demo.

```json
{"op":"tile","dashboard":"series_analytics","version":1,"index":0}
```

Choose **Endpoint** on a saved query to issue its key. The key is scoped to one environment, query and version. Revoking it invalidates all copies for that revision. A key holder can supply any correctly typed input. **Authorize the caller and select permitted inputs on your server** before using the [typed client](examples.md#call-a-report-from-an-application). Keep keys out of client bundles and URLs.

For ad hoc warehouse SQL, pass `engine: "iceberg"` in a query with `op: "preview"` or `op: "save"`. Registered reports retain `engine: "basin"`. Omitting the engine preserves the local API contract.

Use `executedAt`, `dataAt`, `cached`, `stale` and `truncated` to decide whether the result meets the application's freshness and completeness requirements. Timestamps are Unix milliseconds. A query can only report what has reached its sources. Check the upstream watermark and delivery queues independently before switching a live report.
