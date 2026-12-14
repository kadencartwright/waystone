# Waystone Studio

Run `npm run dev` in the repository root, open the URL it prints and sign in to **pilot** with the temporary admin token. Choose **Studio → Dashboards**. The [report walkthrough](examples.md) covers the four listener queries, a recap funnel and retention, and an offline comparison with PostHog responses.

## From a question to a release

1. Open **Queries** and run the SQL below. Declare `event_name` as text and set it to `Recap Completed`. The demo returns four synthetic people. Save the query with a short cache lifetime.
2. Choose **Freeze audience**, give it an unused key and use the returned version in flag targeting. Waystone reruns the saved query with the current inputs. A complete result with a `user_id` column and up to 1,000 rows can become a static audience. Stale or truncated results cannot. Later data changes leave that membership intact.
3. In **Insights**, create a people trend for the same event on `events`. Save it, then choose **Use in experiment**. In **Event catalog**, map the new versioned rule to an outcome in a draft experiment and review the design before publishing. Only unfiltered single-event people trends without a breakdown map to binary outcomes. The experiment defines its own exposure, attribution and maturity windows.
4. Add the saved trend to a dashboard. Share its link with an authenticated teammate. The tile keeps its query revision, parameters and chart type. Saving a newer query leaves the existing dashboard and application endpoint on their prior revision.

```sql
SELECT DISTINCT user_id
FROM events
WHERE event = :event_name AND user_id IS NOT NULL
ORDER BY user_id
```

## Data and freshness

- The flags Worker projects its SDK captures into `events` and accepted release, exposure and outcome records into `experiment_facts`. Join event references on both source and UUID. A later [identity refresh](sources.md) can change current people counts. The D1 experiment report remains authoritative for attribution.
- **Warehouse** shows schemas, refresh status and model SQL. Import a JSON array with typed columns or configure [scheduled exports and Basin readers](sources.md). Direct collector traffic requires a lake source. A manual import replaces a table atomically. A schema change requires a new name.
- A model materializes a read-only query when saved. It refreshes every 5–1,440 minutes. Each definition pins the upstream model revisions it uses. Older revisions continue refreshing for existing consumers. A failed refresh keeps the last successful rows and marks dependent results stale. After recovery refresh the source and then its dependent models in order.
- Snapshots and models have a 10,000-row and 40-column limit. Import requests can be at most 3 MiB. The built-in event and fact streams retain 90 days. Schedule, retention and capacity considerations are in the [deployment guide](deploy.md).
- SQL uses one SQLite `SELECT` or `WITH` statement without semicolons or comments. Bind up to 16 named parameters of type `text`, `number` or `boolean`. Give calculated columns explicit aliases. Reports return up to 1,000 rows and 64 columns. A result above 512 KiB fails. The optional cache lifetime is 0–86,400 seconds. A refresh of a directly referenced table or model invalidates its cached results.

## Access and API

Authenticate with a bearer credential over HTTPS. The environment path selects a separate analytics database. Owners and admins can inspect tables, write SQL, manage sources by name, publish dashboards and create endpoints. Other team members can see the current dashboard definitions and run their fixed tiles. They cannot select arbitrary input values or read the underlying SQL. Review every tile's output before publishing it to the team.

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

Use `executedAt`, `dataAt`, `cached`, `stale` and `truncated` to decide whether the result meets the application's freshness and completeness requirements. Timestamps are Unix milliseconds. A query can only report what has reached its sources. Check the upstream watermark and delivery queues independently before switching a live report.
