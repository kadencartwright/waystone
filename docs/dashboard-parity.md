# Dashboard parity with PostHog

Planning snapshot for 14 December 2026, based on Waystone `d0e347b`. The comparison covers the dashboard workflows in Studio. The [MCP plan](mcp.md) proposes how an agent could use those same workflows.

**Recommendation.** Make a dashboard reusable across a team, a reporting period and a permitted set of customers. A report author should be able to change one series, see which tiles it affects and share the scoped result. A recipient should be able to tell when the data was updated and whether any tiles failed.

**Available** means Waystone supports the named task. **Partial** means the task has a meaningful restriction. **Missing** means there is no first-class workflow. Custom SQL can answer extra questions but does not count as a visual builder. The priorities are recommendations for the pilot. They are independent of coverage. PostHog capabilities can depend on plan, permissions, data source and project settings.

## Compose and organize

Compare [PostHog dashboards](https://posthog.com/docs/product-analytics/dashboards) and [dashboard authoring over MCP](https://posthog.com/docs/product-analytics/surfaces/mcp) with the [Waystone editor](../apps/flags/src/console/studio-dashboards.tsx), [layout](../apps/flags/src/console/studio.css) and [storage model](../apps/flags/src/worker/warehouse.ts).

| Workflow | PostHog | Waystone today | Coverage | Priority |
| --- | --- | --- | --- | --- |
| Build a dashboard | Combine saved insights on a board | Create and edit ordered report tiles | Available | Keep |
| Reuse a saved report | One insight on several boards | Each tile pins its query revision, values and chart | Available | Keep |
| Large dashboards | Supports boards with 40 or more tiles | Maximum 24 tiles. Each mounted tile requests its result | Partial | First |
| Arrange and resize | Drag tiles and mix widths and heights | Move up or remove. Fixed two-column grid stacks on mobile | Partial | First |
| Narrative tiles | Text, Markdown, dividers and images | Report tiles only. Titles come from the query | Missing | First |
| Sections and tabs | Collapsible groups and tabbed views | One flat list | Missing | First |
| Find a dashboard | Search, pin, filter by folder or tag | Dashboard picker. Search matches titles within larger boards only | Partial | First |
| Duplicate and template | Copy boards and reuse team or organization templates | Rebuild manually from saved queries | Missing | First |
| Manage old boards | Delete individual or multiple dashboards | Edit the current definition. No archive or delete action | Missing | Next |
| Cross-project reports | Combine insights from permitted projects | One environment per dashboard | Missing | Later |

A Waystone dashboard revision detects concurrent changes. Saving replaces the current dashboard definition. Prior **query** revisions remain available. Recoverable dashboard history, stable tile identifiers and an edit log are additional requirements for safe agent edits.

## Filter and investigate

Compare [dashboard and tile overrides](https://posthog.com/docs/product-analytics/dashboards), [SQL variables](https://posthog.com/docs/data-warehouse/sql/variables), [trends interactions](https://posthog.com/docs/product-analytics/trends/tips) and [annotations](https://posthog.com/docs/data/annotations) with [Studio types](../apps/flags/src/core/studio.ts), [tile execution](../apps/flags/src/worker/warehouse.ts) and [result display](../apps/flags/src/console/studio-ui.tsx).

| Workflow | PostHog | Waystone today | Coverage | Priority |
| --- | --- | --- | --- | --- |
| Date and interval controls | Change the whole board, override individual tiles | Windows live in the report. No common viewer control | Missing | First |
| Property and cohort filters | Board filters, tile exceptions and opt-outs | Fixed report filters. No board-wide propagation | Partial | First |
| SQL variables | Change named values across participating tiles | Typed query inputs exist. Viewers get fixed tile values | Partial | First |
| Refresh and freshness | Manual tile and board refresh, active-tab auto-refresh | Cache TTL, timestamps, stale and truncation labels, retry. No forced tile refresh | Partial | First |
| Inspect chart data | Inspect the values behind a visualization | Switch between chart and result table | Available | Keep |
| Drill into people | Open contributing people or groups from a point | Admins can inspect the query. No contextual people view | Missing | Next |
| Explain an incident | Time-based chart annotations | No annotation layer | Missing | Next |

In PostHog, a tile can ignore dashboard filters and some warehouse-backed series do not take property overrides. For Waystone, show each tile's effective filters and flag unsupported bindings before execution. An authorization constraint always applies, even on a tile that ignores a reporting filter.

## Analyze and reuse

Compare [PostHog insight types](https://posthog.com/docs/product-analytics/insights), [charts](https://posthog.com/docs/product-analytics/trends/charts), [query tools](https://posthog.com/docs/product-analytics/surfaces/mcp) and [endpoints](https://posthog.com/docs/endpoints/surfaces/web-app) with the [insight compiler](../apps/flags/src/core/insights.ts), [chart renderer](../apps/flags/src/console/studio-chart.tsx), [Studio queries and metrics](studio.md) and [Iceberg registry](iceberg.md).

| Workflow | PostHog | Waystone today | Coverage | Priority |
| --- | --- | --- | --- | --- |
| Core visualizations | Number, table, line and bar | All four, including grouped bars and multiple lines | Available | Keep |
| Chart variety and formatting | Cumulative plots, distributions, unit formatting and more | Four modes. Plots fall back to tables beyond 8 series or 180 labels | Partial | Next |
| Trends and comparisons | Multiple events, formulas and prior-period comparisons | One visual event, events or people. More complex comparisons require SQL | Partial | Next |
| Breakdowns | Multiple property and cohort options | One breakdown and up to five equality filters joined with AND | Partial | Next |
| Funnels | Conversion, drop-off and changes over time | Two to five ordered steps with a conversion window | Partial | Next |
| Retention | Cohort grid and return analysis | Exact-period daily or weekly return counts and rates | Partial | Next |
| Paths, stickiness and lifecycle | Dedicated insight builders | No dedicated builders | Missing | Later |
| SQL and warehouse | Explore events and warehouse tables with HogQL | Local SQLite queries and operator-registered Basin reports. Different SQL dialects | Partial | First |
| App query endpoints | Versioned endpoints for saved reports | Revocable per-revision credentials and typed parameters | Available | Keep |
| Live product widgets | Embed product views such as an experiments list | Experiment facts are queryable. No live experiment widget | Partial | Next |

Waystone also supports [versioned metric definitions](studio.md#shared-metrics) that create count and membership queries. A fresh, complete list of up to 1,000 users can become a frozen audience. Only supported event-based definitions can drive prospective experiment credit. The D1 experiment report determines attribution. A dashboard recomputation cannot change an assignment or credit an outcome.

## Distribute and automate

Compare [access controls](https://posthog.com/docs/settings/access-control), [sharing and embedding](https://posthog.com/docs/product-analytics/sharing), [exports](https://posthog.com/docs/getting-started/data-import-export), [subscriptions](https://posthog.com/docs/product-analytics/subscriptions), [alerts](https://posthog.com/docs/alerts) and [PostHog MCP](https://posthog.com/docs/product-analytics/surfaces/mcp) with [Waystone authorization](../apps/flags/src/worker/studio.ts), [catalog redaction](../apps/flags/src/worker/warehouse.ts) and [team roles](../apps/flags/docs/governance.md).

| Workflow | PostHog | Waystone today | Coverage | Priority |
| --- | --- | --- | --- | --- |
| Team links | Open a board with project access | Signed-in link to an environment and board | Available | Keep |
| Board-level access | Resource-specific view and edit permissions | All team roles see all boards in the environment. Owners and admins author | Partial | First |
| External sharing and embeds | Public or password-protected links and iframe embeds | Team sign-in required. Query keys are server credentials | Missing | First |
| Export results | CSV data and PNG visualization exports | Query API returns JSON. No Studio export controls | Missing | Next |
| Scheduled delivery | Recurring email or Slack snapshots | No dashboard subscriptions | Missing | Next |
| Insight alerts | Threshold and anomaly alerts on supported insights | No dashboard metric alerts | Missing | Next |
| Agent access | Discover, run, create and update dashboards and insights over MCP | Studio HTTP API exists. No MCP server | Missing | First |

## Suggested build order

1. **Read existing boards reliably.** Add the three [read tools](mcp.md#1-start-with-three-read-tools) for approved aggregate results. Give the dashboard picker a searchable index. Use one result contract for the console and MCP, including failure and freshness information.
2. **Make the launch board fit.** Introduce permanent tile IDs, recoverable dashboard revisions, a responsive grid, notes and groups. Raise the tile limit alongside deferred loading and bounded execution. Verify that opening a large board does not immediately run every query.
3. **Bind controls once.** Start with dates and the Series Analytics selector. Let authors map each control to an explicit query parameter or visual filter. Preview the effective scope and incompatible tiles before saving. Apply the same rules in the console, app endpoint and MCP.
4. **Share one definition safely.** Offer a private, independent copy when a team needs its own layout. For boards that differ only by customer or series, keep a common layout and pin each recipient to an approved revision and permitted values. Preview a new revision against those views before upgrading them. Start with authenticated access, add revocation and auditing, then decide whether any report needs a public link.

## What to prove before moving a dashboard

1. **Launch reporting.** Recreate a 40-tile board with 33 reports, seven notes, mixed widths and collapsible sections. Show visible tiles first with bounded concurrency. A slow report must not block the other tiles. Preserve mobile reading order and avoid requests for collapsed sections.
2. **Series Analytics.** One authorized series selection must supply the exact ID to three listener queries and the canonical pathname to the click query. Compare two populated and one empty series at a common cutoff. Reconcile unique people across calendar boundaries and verify that stale or incomplete data is identified. Use the [adapter contract](series-analytics.md) and [comparison fixtures](examples.md).
3. **Reuse and sharing.** Duplicate a board from a template, preview differences, scope access to one recipient and revoke it. Copies start private. Never copy credentials, external links or broader access grants. A recipient must not be able to discover another board or broaden the data by changing a URL, cache key or MCP argument.
4. **Authoring and recovery.** Produce a reviewable change to a copy without changing its source. Detect simultaneous edits, keep historical definitions and restore an old layout as a new revision. Recheck current access when restoring. Historical results require their own snapshots.
5. **Operational parity.** Compare dashboard and application results at the same query revisions, values, time zone and data cutoff. Measure first visible tile, complete board latency, query count and charged scans under cold and warm caches. Use the existing [migration criteria](acceptance.md) for the Series Analytics timing and cost targets.

Start with a read-only inventory of existing boards and classify each tile as reusable, translatable, manually rebuilt or unsupported. Verify who actually consumes shared links before selecting an external delivery mechanism. A direct copy of a dashboard does not translate HogQL semantics or grant permission to migrate its viewers.
