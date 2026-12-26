# Studio warehouse sources

Use a source to refresh a **bounded dataset** in one Waystone environment. A successful pull replaces the prior snapshot, including when the new table is empty. The built-in `events` table has its own merge rule below. Each job reads all pages and validates the schema before returning any rows. A failed pull leaves the previous snapshot available.

## Connect a source

For warehouse-scale exports, configure the [private Iceberg pipeline and readback checks](iceberg.md). The SQLite snapshot path below remains available for smaller datasets.

Set the optional `WAYSTONE_SOURCES` secret on the flags stack during [deployment](deploy.md). Supply a single JSON object keyed first by environment, then by destination table name. The deployed Worker reads the secret. The Studio catalog exposes the names, kinds and cadences of configured sources. Credentials stay out of saved queries and dashboards.

Here is an example for the `staging` project. Replace the illustrative URLs and tokens in your secret store. Use a separate read credential for each upstream service. Omit this setting or use `{}` to disable network pulls.

```json
{
  "staging": {
    "subscriptions": {
      "kind": "json",
      "url": "https://data.example.invalid/staging/subscriptions",
      "token": "replace-with-export-token",
      "columns": { "user_id": "TEXT", "plan": "TEXT", "started_ms": "INTEGER" },
      "everyMinutes": 15
    },
    "episodes": {
      "kind": "csv",
      "url": "https://data.example.invalid/staging/episodes.csv",
      "columns": { "episode_id": "TEXT", "series_id": "TEXT" },
      "everyMinutes": 60
    },
    "lake_events": {
      "kind": "lake-events",
      "warehouse": "00000000000000000000000000000000_waystone-staging",
      "token": "replace-with-basin-query-token",
      "lookbackHours": 1,
      "everyMinutes": 15
    }
  }
}
```

Use lowercase identifiers beginning with a letter, followed by letters, digits or underscores, up to 48 characters. Avoid the reserved prefixes `ws_`, `sqlite_`, `pragma_` and the names `constructor`, `prototype`. Use distinct names for each source, imported table and materialized model. Only `lake-events` can target the built-in `events` name. That destination merges the returned rows by source and UUID, preserving other events. Its 90-day retention still applies. Start with a separate `lake_events` table when comparing a lake extract with the existing event stream or retaining older windows.

To apply later identity links to built-in events, name a `lake-identities` source `identities`. Each successful refresh replaces the reporting map and invalidates direct event queries. An existing materialized model reflects the new grouping after its next refresh. Other destination names make the mapping available for explicit joins. Reporting changes never reassign an experiment unit or rewrite credited outcomes.

Cadence defaults to 15 minutes and accepts integers from 5 through 1,440. An administrator can request a pull in **Studio → Warehouse**, or send `{"op":"refresh","name":"subscriptions"}` to `POST /v1/staging/studio` with their bearer credential. Source URLs, headers, time bounds and credentials are deployment settings. Requests can select only configured names within the authenticated environment. A malformed registry fails validation as a whole.

After the first refresh, try a Studio query that groups active listeners by plan. This example assumes at most one subscription per user.

```sql
SELECT coalesce(s.plan, 'free') AS plan, count(DISTINCT e.user_id) AS listeners
FROM lake_events e
LEFT JOIN subscriptions s ON s.user_id = e.user_id
WHERE e.event = 'Listen'
GROUP BY coalesce(s.plan, 'free')
ORDER BY listeners DESC
```

## HTTPS exports

Use an environment-specific HTTPS export from your database, application or object store. The upstream must restrict the returned rows to the intended project. An optional `token` is sent as a bearer credential. The Worker makes a GET request and accepts HTTP 200 only. Redirects and partial responses fail.

- **JSON** accepts an array of objects, or an envelope such as `{"rows":[{"user_id":"u1","plan":"plus","started_ms":1700000000000}],"nextCursor":"page2"}`. The Worker sends the next opaque token as `?cursor=page2` on the same endpoint. Omit `nextCursor` or set it to `null` at the end. The export should tie all cursors to a single point-in-time snapshot. Do not preconfigure a `cursor` query parameter.
- **CSV** accepts one UTF-8 document with a header matching the declared columns in any order. Quote embedded commas and newlines, and double literal quotes. Empty numeric fields map to SQL null. Empty text remains an empty string. Use `TEXT` for identifiers that have leading zeros.

Declare each column as `TEXT`, `INTEGER` or `REAL`. JSON rows must have exactly those fields. Use strings, safe integers, finite numbers or null. Encode nested values as JSON strings when needed. The same type checks apply to Iceberg projections.

## Iceberg and backfills

Cloudflare now calls R2 SQL [Basin SQL](https://developers.cloudflare.com/basin/sql/). Use the ingestion stack's `warehouse` output and a dedicated [Basin query credential](https://developers.cloudflare.com/basin-sql/query-data/#authentication). Each reader issues a fixed read-only query to Cloudflare's Basin HTTP API. It applies the environment name as a `project_id` restriction on every base table before ranking or joining.

| Kind | Snapshot contents |
| --- | --- |
| `lake-events` | Logical product events with `uuid`, `source`, `user_id`, `event`, `timestamp` in milliseconds, JSON text `properties` and `session_id`. The first accepted source and UUID pair wins. A newer identity link resolves the current user. |
| `lake-identities` | Latest profile or link per distinct ID. Columns are `distinct_id`, `user_id`, `kind`, `properties` and `version`. Erased people are left out. There is no date filter. |
| `lake-facts` | [Experiment facts](../apps/flags/src/worker/productSql.ts) with identical delivery retries collapsed and conflicting fact IDs excluded. The D1 report remains authoritative for release decisions. |
| `iceberg` | A projection of an existing table. Provide `warehouse`, `token`, `table` such as `reporting.episode_totals` and `columns` as in the JSON example. The upstream table must have a `project_id` column. |

For events and facts, `lookbackHours` defaults to 24 and supports whole hours between 1 and 8,760. To backfill a fixed interval, give the source a new name and replace `lookbackHours` with both `fromMs` (inclusive) and `toMs` (exclusive) in Unix milliseconds. The event reader narrows payloads and identity lookups to the requested interval's candidates and checks their first received copies against all project history. Fact conflicts are resolved before date filtering. The [canonical reader rules](../apps/flags/src/worker/productSql.ts) account for late identity updates and independent Iceberg commits. Refresh after late arrivals. Keep intervals disjoint when combining backfills with `UNION ALL`.

## Operating limits

- Each snapshot permits 10,000 rows, 40 columns, 32 KiB per text value and 3 MiB for the complete serialized dataset. Upstream content is bounded at 4 MiB decoded across up to 12 pages. Each pull has a 20-second network deadline. The client retries a failed connection or server error once unless the server supplies `Retry-After`. On failure the next pull starts from the first page.
- Basin may [reject large scans or window functions](https://developers.cloudflare.com/basin-sql/reference/limitations-best-practices/#runtime-constraints) even when the returned time range is small. The lake readers preserve deduplication across the project's history. For high-volume projects, prepare a smaller project-scoped aggregate upstream and pull that result with `iceberg` or HTTPS. This pilot does not stream a full production warehouse into a Durable Object.
- Run `pnpm --filter @waystone/flags exec vitest run test/sources.test.ts` for offline connector tests. They use synthetic HTTP responses and execute the generated lake queries against SQLite. Confirm permissions, live query budgets, costs and Iceberg freshness separately before migrating consumers.
