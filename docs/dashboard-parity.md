# Dashboard parity with PostHog

This comparison covers dashboard workflows in the local Waystone pilot as of 14 December 2026. **Available** means the named workflow can be completed in Studio. **Partial** means a material difference remains. These labels describe workflow coverage. They do not establish numerical equivalence, a production cost target or a successful migration of an organization's dashboards.

Start with [Studio](studio.md), the [fixture walkthrough](examples.md) or the [MCP setup](mcp.md). The implementation keeps each report pinned to its saved revision. A new report revision cannot silently change a live dashboard.

## Compose and organize

Compare [PostHog dashboards](https://posthog.com/docs/product-analytics/dashboards) and [dashboard authoring over MCP](https://posthog.com/docs/product-analytics/surfaces/mcp) with the [Waystone editor](../apps/flags/src/console/studio-dashboards.tsx), [layout](../apps/flags/src/console/dashboard-layout.css) and [storage model](../apps/flags/src/worker/dashboards.ts).

| Workflow | PostHog | Waystone today | Coverage |
| --- | --- | --- | --- |
| Build a dashboard | Combine saved insights on a board | Create, edit and link to boards in Studio | Available |
| Reuse a saved report | One insight on several boards | Reuse a pinned query revision with its parameters, chart and display format | Available |
| Large dashboards | Supports boards with 40 or more tiles | Up to 100 tiles within the request limit. Four concurrent reads, offscreen deferral and explicit load-all | Available |
| Arrange and resize | Drag tiles and mix widths and heights | Drag or use move controls. Resize a 12-column grid with mobile reflow | Available |
| Narrative tiles | Text, Markdown, dividers and images | Markdown subset, dividers, links and HTTPS images | Available |
| Sections and tabs | Collapsible groups and tabbed views | Collapsible sections and tabbed views defer reports outside the active view | Available |
| Find a dashboard | Search, pin, filter by folder or tag | Search keys, titles, descriptions, tags and folders. Pin and filter boards | Available |
| Duplicate and template | Copy boards and reuse team or organization templates | Use a template or duplicate a board as an independent private copy within the environment | Available |
| Manage old boards | Delete individual or multiple dashboards | Archive individually or in an atomic selection. Restore from revision history | Available |
| Cross-project reports | Combine insights from permitted projects | Deployment owner can combine up to 20 distinct remote report revisions. Other roles, embeds and schedules cannot use those boards | Partial |

Stable tile IDs survive a move. Every save checks the expected revision, records the author and retains the old layout. Restoring creates a new revision while preserving current access. Templates make independent copies. There is no linked instance or upgrade mechanism.

## Filter and investigate

Compare [dashboard and tile overrides](https://posthog.com/docs/product-analytics/dashboards), [SQL variables](https://posthog.com/docs/data-warehouse/sql/variables), [trends interactions](https://posthog.com/docs/product-analytics/trends/tips) and [annotations](https://posthog.com/docs/data/annotations) with [Studio types](../apps/flags/src/core/studio.ts), [tile execution](../apps/flags/src/worker/warehouse.ts) and [result display](../apps/flags/src/console/studio-ui.tsx).

| Workflow | PostHog | Waystone today | Coverage |
| --- | --- | --- | --- |
| Date and interval controls | Change the whole board, override individual tiles | Dates, lookback and day or week controls with tile overrides and opt-outs on visual reports | Available |
| Property and cohort filters | Board filters, tile exceptions and opt-outs | Admins can set equality filters, a breakdown and a versioned local metric cohort. SQL tiles identify skipped controls | Partial |
| SQL variables | Change named values across participating tiles | Typed bindings and named choices across parameters, including ID-to-path mappings | Available |
| Refresh and freshness | Manual tile and board refresh, active-tab auto-refresh | Tile and board refresh, active-tab timer, stale and truncation markers. Forced cache bypass requires admin access | Available |
| Inspect chart data | Inspect the values behind a visualization | Switch a chart to the result table and export rows | Available |
| Drill into people | Open contributing people or groups from a point | Admins can inspect IDs for supported local visual points. Formula, cumulative and SQL views lack contributing-person drilldown | Partial |
| Explain an incident | Time-based chart annotations | Board annotations mark matching chart dates | Available |

The [Series Analytics example](series-analytics.md) binds a single approved choice to three series IDs and one pathname. A tile can ignore reporting filters. Access checks always apply. A board's allowed choices must be appropriate for all its viewers.

## Analyze and reuse

Compare [PostHog insight types](https://posthog.com/docs/product-analytics/insights), [charts](https://posthog.com/docs/product-analytics/trends/charts), [query tools](https://posthog.com/docs/product-analytics/surfaces/mcp) and [endpoints](https://posthog.com/docs/endpoints/surfaces/web-app) with the [insight compiler](../apps/flags/src/core/insights.ts), [chart renderer](../apps/flags/src/console/studio-chart.tsx), [Studio queries and metrics](studio.md) and [Iceberg registry](iceberg.md).

| Workflow | PostHog | Waystone today | Coverage |
| --- | --- | --- | --- |
| Core visualizations | Number, table, line and bar | Numbers, tables, lines and grouped bars | Available |
| Chart variety and formatting | Cumulative plots, distributions, unit formatting and more | [15 displays](chart-design.md) including cumulative, stacked, scatter, heatmap, funnel, flow and journey. Number, percent, USD and duration units | Available |
| Trends and comparisons | Multiple events, formulas and prior-period comparisons | Up to six events, formulas and prior-period comparison | Available |
| Breakdowns | Multiple property and cohort options | Up to two top-level properties, all or any conditions and an additional dashboard filter group. Cohorts filter the population | Partial |
| Funnels | [Multiple step orders, conversion, drop-off and trends](https://posthog.com/docs/product-analytics/funnels) | [Two to five ordered steps](chart-design.md#funnels), segment comparison, drop-off and conversion by entry date. One window from each person’s first entry | Partial |
| Retention | Cohort grid and return analysis | Curves and cohort grids for exact or on-or-after daily and weekly returns | Available |
| Paths | [Explore paths from chosen start or end points](https://posthog.com/docs/product-analytics/paths) | [Flow and matrix](chart-design.md#paths-and-transition-matrices) compare consecutive pairs. [Journeys](chart-design.md#journeys) follow the first five selected events per person or recorded session. No arbitrary start or end anchors | Partial |
| Stickiness and lifecycle | Dedicated insight builders | Count distinct active days or weeks and classify new, returning, resurrected and dormant users. Lifecycle depends on available history | Partial |
| SQL and warehouse | Explore events and warehouse tables with HogQL | SQL editor with syntax highlighting for local SQLite and Iceberg through Basin SQL. Approved Basin reports are read-only. HogQL requires translation. No arbitrary cross-engine joins | Partial |
| App query endpoints | Versioned endpoints for saved reports | Revocable per-revision credentials and typed parameters | Available |
| Live product widgets | Embed product views such as an experiments list | Experiment activity from projected exposures and outcomes. The experiment report provides inference and authoritative attribution | Partial |

Waystone also supports [versioned metric definitions](studio.md#shared-metrics) that create count and membership queries. A fresh, complete list of up to 1,000 users can become a frozen audience. Only supported event-based definitions can drive prospective experiment credit. The D1 experiment report determines attribution. A dashboard recomputation cannot change an assignment or credit an outcome.

## Distribute and automate

Compare [access controls](https://posthog.com/docs/settings/access-control), [sharing and embedding](https://posthog.com/docs/product-analytics/sharing), [exports](https://posthog.com/docs/getting-started/data-import-export), [subscriptions](https://posthog.com/docs/product-analytics/subscriptions), [alerts](https://posthog.com/docs/alerts) and [PostHog MCP](https://posthog.com/docs/product-analytics/surfaces/mcp) with [Waystone authorization](../apps/flags/src/worker/studio.ts), [catalog redaction](../apps/flags/src/worker/warehouse.ts) and [team roles](../apps/flags/docs/governance.md).

| Workflow | PostHog | Waystone today | Coverage |
| --- | --- | --- | --- |
| Team links | Open a board with project access | Environment and dashboard links check current access | Available |
| Board-level access | Resource-specific view and edit permissions | Team or private with invited viewers and layout editors. Query authoring and sharing require admin access | Available |
| External sharing and embeds | Public or password-protected links and iframe embeds | Optional password and expiry, iframe reader, revocation and rotation. Links show fixed saved defaults and expire on edit | Available |
| Export results | CSV data and PNG visualization exports | CSV per tile or open view, PNG and browser print or PDF. Cross-origin image restrictions apply | Available |
| Scheduled delivery | Recurring email or Slack snapshots | Plain-text numeric summaries to approved Slack, email relay or signed webhook destinations. No chart attachments | Partial |
| Insight alerts | Threshold and anomaly alerts on supported insights | Threshold, percentage change and rolling standard-deviation rules. No seasonal anomaly model | Partial |
| Agent access | Discover, run, create and update dashboards and insights over MCP | Local stdio tools read approved reports and stage dashboards, insights and optional SQL changes for independent review. Hosted OAuth is outstanding | Partial |

## What the pilot proves

- The [browser suite](../apps/flags/scripts/test-studio.ts) opens a 100-tile board and verifies that the last tile waits until scrolling. It covers responsive layouts, public sharing, revocation, charts, CSV and PNG export, bulk archive, restore and an owner-only remote report.
- The [chart tests](../apps/flags/scripts/test-charts.ts) check funnel proportions, keyboard selection in the matrix, journey drilldown and narrow screens. The [journey SQL tests](../apps/flags/test/journey-sql.test.ts) check the underlying sequences.
- The [Worker tests](../apps/flags/test/dashboard-store.test.ts) cover private access, redacted layout edits, choices, cohort-aware cache isolation, drilldown, archive transactions and fixed external views. [Delivery tests](../apps/flags/test/dashboard-delivery.test.ts) run against simulated destinations.
- The [demo](../scripts/demo.mjs) and [MCP tests](../scripts/mcp.test.mjs) exercise synthetic Series Analytics data, revision checks, isolated credential scopes and independently reviewed changes.

## Before production migration

Reconcile populated and empty series, funnel steps, retention and calendar boundaries against the actual reports. Classify each HogQL query separately. Validate identity joins and permissions with the intended recipients. Check real credentials and delivery destinations in a private pilot. Measure cold and warm board latency, model freshness and billed scans using the [migration criteria](acceptance.md). Neither deployed Cloudflare performance nor organization-wide PostHog result parity is established by local fixtures.
