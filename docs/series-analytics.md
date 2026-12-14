# Series Analytics adapter

`createSeriesAnalyticsAdapter` in the Waystone server SDK translates the four Series Analytics endpoints into versioned query requests. Each endpoint requires its own environment-scoped credential. The [adapter tests](../apps/flags/test/series-analytics.test.ts) run the Studio fixtures for two populated series and an empty one. Those fixtures do not establish production parity, scale or historical completeness.

## Request-scoped use

Authorize the signed-in user for the station and series **before** checking any application cache. Resolve the exact series ID and canonical pathname on the server. Keep the four credentials out of the browser. One invocation could use the following shape.

```ts
import { createSeriesAnalyticsAdapter, type SeriesCredentials } from "@waystone/server"

const credentials: SeriesCredentials = await getServerQueryCredentials()
const adapter = createSeriesAnalyticsAdapter({
  origin: waystoneOrigin,
  environment: "preview",
  credentials,
  projectId: applicationProjectId,
  scope: {
    productionSeriesId: authorizedSeries.id,
    productionSeriesPathname: authorizedSeries.pathname,
  },
  authorize: (scope, endpoint) => mayReadReport(signedInUser, station, scope, endpoint),
})

const monthly = await adapter.run("series_analytics_unique_monthly_listeners", {
  refresh: "force",
  variables: { series_id: authorizedSeries.id },
})
const uniqueListeners = monthly.results[0][0]
```

Each credential is `{ key, version }` indexed by the full endpoint name. The adapter checks the one allowed parameter against the exact authorized value before calling the query. Review each published definition for station isolation. The example SQL retains the legacy substring matching semantics for series membership and paths. Authorization of a parameter alone cannot prevent overlapping substrings in the underlying data.

| Endpoint | Variable | Returned columns |
| --- | --- | --- |
| `series_analytics_unique_monthly_listeners` | `series_id` | `value` |
| `series_analytics_weekly_active_listeners` | `series_id` | `date, value` |
| `series_analytics_unique_daily_listeners` | `series_id` | `date, value` |
| `series_analytics_related_resource_clicks` | `pathname` | `date, value` |

The in-process `adapter.fetchImpl` accepts the existing application's POST paths under `/api/projects/{projectId}/endpoints/{endpoint}/run`. It reads `{ refresh, variables }` and emits `{ columns, results, hasMore: false }` with tuple rows. It never forwards the original URL or headers. Requests for provider metadata return 404 so the current metadata probe falls back to ordinary caching. The application still expects its original environment configuration and checks its own one-minute cache before calling this transport. Keep shadow and serving caches separate during a comparison. This repository does not change the consuming application or its routing.

A force request bypasses the query result cache. It does not trigger a warehouse sync. The adapter rejects any forced result marked cached, reports marked stale or truncated, unknown freshness, future timestamps, a previous Chicago execution date, invalid counts and missing, duplicate or unsorted buckets. The data timestamp must be no more than 20 minutes old for listener reports and 30 minutes for clicks. The five-second query timeout propagates through the fetch signal. A failed check returns an unavailable response through `fetchImpl`. It never substitutes a fabricated zero. Continue to verify the 15-minute model schedule, source completeness and cold execution under representative load separately.
