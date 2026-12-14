# Reading Waymark Iceberg tables

Use [resolved_events.sql](../sql/resolved_events.sql) when counting events or grouping them by the person currently associated with each event. It is one read-only query over `waymark.events` and `waymark.identities`. The query leaves both tables intact. [reconcile.sql](../sql/reconcile.sql) checks physical delivery counts and UUID reuse using only project, source, UUID and version columns.

## What one row means

- The first accepted version of each `(project_id, source, uuid)` wins. Keep UUIDs stable when retrying the same event and issue a new one for each new event. A replay of an identical outbox payload ties on version and has identical data, so either copy gives the same result. A reused UUID after receipt expiry can have multiple versions. Selecting the first event cannot undo a later identity mutation.
- Identity rows are full profile snapshots or links. A single identify can emit a profile and many links sharing a source UUID and version. Rank **all kinds together** by descending `ingest_version` per `(project_id, distinct_id)`. Equal versions within that key represent duplicate copies of the same row. The journal emits new links for every member when its root moves. One lookup therefore covers a device that has changed roots several times.
- Join the resulting person ID to its latest profile within the same project. For a device that signed in after a visit, `distinct_id` still names the device and `person_id_at_ingest` preserves the original attribution. The returned `person_id` names the account. The `is_identified` and `is_identified_at_ingest` columns follow the same distinction. Anonymous events with no profile remain visible.
- `properties_json` contains the original event properties. `person_properties_json` contains current person properties, or SQL `NULL` when the profile is unavailable. `profile_version` records the selected profile version. Use `occurred_at_ms` for behavioral analysis and `ingest_version` for journal ordering. Versions are local to a project.

The pipelines roll and commit independently. The event's own person ID takes precedence over a stale mapping during delivery lag. A profile can still be missing or out of date until the identity rows land. Re-run after both streams catch up. An earlier daily extract cannot learn about tomorrow's login on its own. Refresh affected rows by joining on the original distinct ID, or keep that join in your reader.

## Flag timelines and outcomes

Use the [bridge reader guide](bridge.md) for exposure timelines, outcome counts and physical delivery reconciliation. The `source` and `subject` columns are set by the collector. A property with the same name is ordinary event data and must never be used as a claim of provenance.

## Basin SQL

Use the warehouse from the Alchemy outputs with a [read-only query token](https://developers.cloudflare.com/basin-sql/query-data/) in `WRANGLER_BASIN_SQL_AUTH_TOKEN`. For a small test warehouse run these from `apps/ingest`.

```sh
pnpm dlx wrangler basin sql query "$WAREHOUSE" "$(cat sql/resolved_events.sql)"
pnpm dlx wrangler basin sql query "$WAREHOUSE" "$(cat sql/reconcile.sql)"
```

These examples read **all projects**. Every partition and join includes `project_id` to prevent cross-project merges. That protects attribution only. Restrict warehouse credentials separately and apply the reader's project filter to all base tables before exposing results.

[Basin SQL](https://developers.cloudflare.com/basin-sql/sql-reference/) supports the CTEs, inline window functions and joins used here. It defaults to 500 result rows. For totals, aggregate the resolved rows in SQL before returning results. For paging, use a stable order such as `ORDER BY e.project_id, e.source, e.uuid` before `LIMIT` and `OFFSET`. The underlying tables can change between pages.

Basin [checks window memory budgets](https://developers.cloudflare.com/basin-sql/reference/limitations-best-practices/) before execution. A final limit alone may still produce a 400 error on a large warehouse. Use `EXPLAIN` and restrict inputs first.

- Insert `WHERE e.project_id = 'example' AND e.uuid LIKE 'ab%'` after `FROM waymark.events e` and `WHERE i.project_id = 'example'` after `FROM waymark.identities i` to examine one UUID prefix. Use disjoint, exhaustive ranges when dividing the full workload. UUIDs may be arbitrary strings.
- Filter reporting dates after selecting the winning event when retries may have different timestamps. Filtering the raw events first can hide a previous acceptance. Keep identity history for the project across the whole date range and beyond it so earlier events can resolve against later logins.

The event and identity queries also use standard Iceberg reader features. The flag-specific SQL uses [Basin JSON functions](https://developers.cloudflare.com/basin-sql/sql-reference/scalar-functions/#json-functions) and needs equivalent typed JSON accessors on other engines. For example, use Cloudflare's [DuckDB connection instructions](https://developers.cloudflare.com/basin-catalog/config-examples/duckdb/) with a read-only token, the catalog URI and warehouse. Select the attached catalog as the active database and run the SQL unchanged, or qualify both tables with the attached catalog name. No separate query engine is required by ingestion.

The [offline test](../tests/query.test.ts) feeds real local Worker output into an in-memory SQLite database and executes both SQL files. It covers unrelated projects reusing the same IDs, duplicate and out-of-order deliveries, identity lag, a moved alias and a newer profile. It cannot certify Basin's runtime budget or live Iceberg commits.
