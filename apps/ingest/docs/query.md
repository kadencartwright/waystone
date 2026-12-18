# Reading Waymark Iceberg tables

Use [resolved_events.sql](../sql/resolved_events.sql) when counting events or grouping them by the person currently associated with each event. It is one read-only query over `waymark.events`, `waymark.identities` and `waymark.denials`. The query changes nothing. [reconcile.sql](../sql/reconcile.sql) counts physical copies and repeated requests using only project, source, UUID and receive time.

## What one row means

- The first received copy of each `(project_id, source, uuid)` wins. Every retried request stores its events again, so a raw `COUNT(*)` over the table counts too many. Keep UUIDs stable when retrying and issue a new one for each new event.
- Identity rows are profiles, links or decisions. Skip `kind = 'decision'`, then rank the rest by descending `version` per `(project_id, distinct_id)`. Equal versions are copies of the same row. The fold writes new links for every member when its root moves, and mirrors link rows into `waymark.links` so event readers need not scan profile trait history. One lookup therefore covers a device that has changed roots several times.
- An ID without an identity row is its own person. The fold runs hourly, so `person_id` for a device that just signed in names the device until then and the account afterwards. Events keep only the original `distinct_id`.
- `waymark.denials` holds opt-outs and erasures. An erasure hides every event of the ID and of everyone linked to it. An opt-out hides public and signed events received between it and the next decision on the same ID. Events from the flags Worker were checked when they were accepted. **A query that skips this table can return people who opted out.** Resolve people against the full mapping first and filter afterwards. Dropping erased rows from the mapping instead would show their devices as strangers.
- `properties_json` contains the original event properties. `person_properties_json` contains current person properties, or SQL `NULL` when there is no profile. `profile_version` records the selected profile version. Use `occurred_at_ms` for behavioral analysis.

## Repeated events

Finding the first copy of every event means comparing all of them, which is most of the work of a report. `waymark.repeats` lists the few that have copies. The largest `through_ms` among rows with `kind = 'mark'` says how far the list is complete, by the arrival time `__ingest_ts` that Cloudflare adds to each row. [Studio's reader](../../flags/src/worker/icebergRelations.ts) treats events in three groups:

- Stored by then and not listed: there is one copy. Use it as it is.
- Listed with `kind = 'event'`: keep the first copy, as above.
- Stored later and not listed: keep the first copy, and drop it if an earlier group has one.

Take the mark first and the events second. The list only grows, so an old mark stays true. Without a mark, compare everything as `resolved_events.sql` does.

A copy that arrives more than seven days after the first is not looked for, and counts as another event. A row that takes more than 15 minutes to become visible can count twice until a later run finds it, as long as that is within a day.

## Delays

The pipelines roll and commit independently, about every five minutes. An earlier daily extract cannot learn about tomorrow's login on its own. Refresh affected rows by joining on the distinct ID, or keep that join in your reader.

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

- Insert `WHERE e.project_id = 'example' AND e.uuid LIKE 'ab%'` after `FROM waymark.events e` `WHERE i.project_id = 'example' AND` in front of the identity condition, and `WHERE d.project_id = 'example'` after `FROM waymark.denials d` to examine one UUID prefix. Use disjoint, exhaustive ranges when dividing the full workload. UUIDs may be arbitrary strings.
- Filter reporting dates after selecting the winning event when retries may have different timestamps. Filtering the raw events first can hide a previous acceptance. Keep identity history for the project across the whole date range and beyond it so earlier events can resolve against later logins.

The event and identity queries also use standard Iceberg reader features. The flag-specific SQL uses [Basin JSON functions](https://developers.cloudflare.com/basin-sql/sql-reference/scalar-functions/#json-functions) and needs equivalent typed JSON accessors on other engines. For example, use Cloudflare's [DuckDB connection instructions](https://developers.cloudflare.com/basin-catalog/config-examples/duckdb/) with a read-only token, the catalog URI and warehouse. Select the attached catalog as the active database and run the SQL unchanged, or qualify both tables with the attached catalog name. No separate query engine is required by ingestion.

The [offline test](../tests/query.test.ts) feeds real local Worker output into an in-memory SQLite database and executes the SQL files. `pnpm --filter @waystone/flags test:alchemy` runs every query in this directory, the fold's and Studio's on a local DataFusion engine with Parquet files and [compares the rows](../../flags/scripts/test-lake-engine.ts). Neither can certify Basin's runtime budget or live Iceberg commits.
