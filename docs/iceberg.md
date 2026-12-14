# Querying and publishing Iceberg datasets

Studio can publish paged exports and model results to the same R2 catalog as the three ingestion tables. The [Alchemy resources](../apps/flags/infra-lake.ts) create a private stream, a landing bucket and a Parquet sink for `waymark.datasets`. Each record has a project, dataset, generation, ordinal, row key, JSON payload and deletion bit. This shared physical schema permits independent logical schemas. JSON extraction and ranking add query cost. Measure that cost before selecting a production layout.

## Run Iceberg locally

Follow the [local setup](../README.md#run-locally). With Node 24, pnpm and `uv` installed, `pnpm dev` from the repository root starts the [Alchemy development stack](../apps/flags/alchemy.dev.ts). Its [LocalBasin provider](../apps/flags/infra-local-basin.ts) starts a loopback process with `uv`, which supplies Python 3.12 and the pinned dependencies. Alchemy owns the process lifetime. No live Basin, R2 credentials or separate Python setup are required.

Sign in to **pilot** using the local admin value from the ignored `apps/flags/.local/secrets.env` file. In **Studio → Queries**, open **Event counts · Iceberg** and choose **Run without cache**. The [seed](../apps/flags/scripts/seed.ts) bootstraps an empty project through the Worker APIs. Its sample dashboards separately exercise Studio's recent event projection and imported tables. The local registry starts with the three ingestion relations and no additional dataset definitions.

| Operation | How it runs locally |
| --- | --- |
| Deliver events, identities, facts and datasets | The same Worker code calls `send(rows)`. [Local stream bindings](../apps/flags/scripts/local-basin.ts) forward batches to [PyIceberg](../scripts/local-basin.py), which commits Parquet files under `apps/flags/.local/iceberg`. SQLite stores catalog pointers and accepted batches waiting for commit. |
| Run an Iceberg query | Studio validates and scopes SQL as it does in production. A local Worker binding accepts the Basin request and returns the same response shape. DataFusion evaluates the query against the latest committed snapshots. |
| Restart | Alchemy reuses Worker state in `apps/flags/.alchemy` and the local catalog and files. Preserve the local keys with that state. |

Local sends enforce the [5 MB ingestion limit](https://developers.cloudflare.com/basin-pipelines/platform/limits/) on the encoded request. Acknowledged batches survive a restart. As in [Basin streams](https://developers.cloudflare.com/basin-pipelines/streams/writing-to-streams/), schema validation happens after acceptance. Invalid rows are dropped independently and the Alchemy log reports the count and stream. Commit processing starts after one second by default. Set `WAYSTONE_LOCAL_COMMIT_MS=30000` when starting Alchemy to exercise a 30-second delay. Values from zero to 3,600,000 are supported. Run queries without cache when checking visibility.

Run `pnpm --filter @waystone/flags test:alchemy` from the repository root. The [local integration tests](../apps/flags/scripts/test-local-basin.ts) exercise every Studio SQL function against DataFusion, including [nested JSON paths](https://developers.cloudflare.com/basin-sql/sql-reference/scalar-functions/), timestamps and [sample variance](https://developers.cloudflare.com/basin-sql/sql-reference/aggregate-functions/). Use `json_get_str(properties, 'items', 0, 'label')` to read the first item's label. Use `json_contains` to distinguish a missing key from a present JSON null. Typed getters return SQL null on mismatches.

Use small synthetic datasets. The local service serializes requests and loads the tables into memory for each query. This exercises query execution and delayed visibility locally. It cannot establish identical results for every expression, cloud scheduling, access policies, production quotas or scan costs.

## Query existing Iceberg tables

Deploy the [ingestion stack](deploy.md) and use its catalog bucket. For read-only use, the flags Worker needs just the `WAYSTONE_LAKE` secret below in addition to its usual deployment settings. You can leave `WAYSTONE_LAKE_BUCKET` unset when there are no additional datasets to publish. Use the actual environment name, matching the ingestion project ID. Replace the example warehouse and [Basin SQL credential](https://developers.cloudflare.com/basin-sql/query-data/) with values scoped to the intended bucket.

```json
{
  "staging": {
    "warehouse": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_staging-lake",
    "token": "replace-with-warehouse-read-token",
    "datasets": {},
    "reports": {}
  }
}
```

After deploying, open **Studio → Queries → Browse tables** as an owner or admin. The list describes the configured schemas. Run a query to verify connectivity. The secret remains on the Worker.

| Relation | Data available to SQL |
| --- | --- |
| `events` | The first delivery per source and UUID in this project, resolved against current identity links and profile traits. `user_id`, `timestamp` and `properties` alias the current person ID, occurrence time in milliseconds and event properties JSON. The original person remains in `person_id_at_ingest`. |
| `identities` | The latest link or profile per distinct ID, ranked together. |
| `facts` | Exposure, release and outcome records with repeated deliveries collapsed and conflicting fact IDs excluded. Experiment units stay as assigned. Join event references on both `source` and UUID. |
| Registered datasets | The latest verified generation of each source or model, including incremental corrections and removals. A colliding name gains a `dataset_` prefix. Use the name shown by Studio. |

For a first check, capture a distinctive event through the collector, wait for the stream to commit, and bind its name to `:action`. Check that its first and last timestamps match the expected project. A previously committed event older than 90 days also works. Choose **Run without cache** for a saved revision.

```sql
SELECT event AS label, count(*) AS value,
       min(occurred_at_ms) AS first_ms, max(occurred_at_ms) AS last_ms
FROM events
WHERE event = :action
GROUP BY event
```

Use the [SQL editor](studio.md#query-the-warehouse) to publish revisions for dashboards, application endpoints and frozen audiences. For a versioned SQL metric, choose **Metrics → People from a SQL query** and return `user_id`. The count and member reports share the same warehouse definition.

- **Scope.** The Worker [parses and rebuilds](../apps/flags/src/worker/icebergSql.ts) each statement. It resolves table references only to named relations or prior CTEs, and filters every physical source by project before deduplication and joins. The interactive subset includes nonrecursive `WITH`, joins, subqueries, `UNION`, aggregates, window functions, JSON extraction and typed `:name` parameters. Use simple lowercase identifiers. Catalog-qualified names, table functions, comments, semicolons, writes and unsupported expressions are rejected. See the [Basin SQL reference](https://developers.cloudflare.com/basin-sql/sql-reference/) for the underlying engine.
- **Freshness.** An event appears after its Iceberg commit. The streams commit independently. A result using any ingestion stream has `dataAt: 0` because there is no common verified cutoff. The optional cache lifetime still applies. Dataset-only reads track verified upstream generations. A missing first snapshot, changed definition or failed Basin request cannot redirect a read to SQLite.
- **Scale.** The entire committed history is eligible for analysis. Studio returns up to 1,000 rows and 64 columns with a 512 KiB response budget. These output limits do not cap scanned bytes. Use the [scan counters](cost.md#measure-warehouse-scans) and check [Basin limits](https://developers.cloudflare.com/basin-sql/reference/limitations-best-practices/) before scheduling expensive reports. Identity resolution and retry handling can require full-history windows even under a narrow date filter.

## Configure a staging project

Use the [deployment guide](deploy.md) to create the isolated ingestion stack first. Configure the flags stack with the following settings.

| Setting | Value |
| --- | --- |
| `WAYSTONE_LAKE_BUCKET` | Existing R2 catalog bucket name from the ingestion stack. The development stack supplies its own local bindings. |
| `BASIN_CATALOG_TOKEN` | Secret used by Alchemy to set up the dataset sink. |
| `WAYSTONE_LAKE` | Secret JSON registry. Supply a read token and the matching warehouse name per environment. |

This example expects an R2 export from SQL Server and produces an Iceberg model with one record per listener. The JSON object order puts upstream datasets before their dependents. Replace both example credentials before deployment. Keep SQL in the registry under operator control. The SQL token can read everything its catalog grants, so review every model and report for tenant boundaries. Refer to local input names in SQL. Waystone constructs those relations from the project's verified generations.

```json
{
  "staging": {
    "warehouse": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa_staging-lake",
    "token": "replace-with-read-token",
    "datasets": {
      "listens": {
        "kind": "r2", "prefix": "staging/listens/",
        "profile": "sql-server-listens", "everyMinutes": 15
      },
      "listeners": {
        "kind": "model", "inputs": ["listens"], "everyMinutes": 15,
        "sql": "SELECT user_id, count(*) AS plays FROM listens WHERE user_id IS NOT NULL GROUP BY user_id",
        "columns": { "user_id": "TEXT", "plays": "INTEGER" },
        "key": "user_id", "pageSize": 1000
      }
    },
    "reports": {
      "repeat_listeners": {
        "inputs": ["listeners"], "params": {},
        "sql": "SELECT user_id FROM listeners WHERE plays >= 2"
      },
      "audience_size": {
        "inputs": ["listeners"], "params": { "minimum": "number" },
        "sql": "SELECT count(*) AS value FROM listeners WHERE plays >= :minimum"
      }
    }
  }
}
```

Upload the first object to `staging/listens/latest.json` in the landing bucket, after any referenced pages. The following example is a complete snapshot.

```json
{
  "snapshot": "source-cutoff-42",
  "rows": [
    { "id": "15", "user_id": "listener-1", "cms_id": "track-1", "created_utc": "2026-10-29T19:30:00Z", "progress_percentage": 90 }
  ],
  "next": null
}
```

Choose **Studio → Warehouse → Sync Iceberg** or wait for the scheduler. Wait for both tables to show **ready**. Under **Queries**, choose the registered report to preview or publish a revision, issue a scoped endpoint key or pin a dashboard tile. **Metrics** can use an unparameterized report returning `user_id`. Studio rejects changes to registered SQL or parameters and rejects an existing revision if its input definitions changed. To keep old consumers running through a change, retain their original registry entries under their original names and add new ones.

## Connector contracts

The [Effect extraction step](../apps/flags/src/worker/lake.ts) accepts either a sequence of R2 objects or an HTTPS cursor endpoint. A cursor source uses `kind: "cursor"`, an HTTPS `url` and an optional bearer `token`. A generic feed declares `columns` and a unique nonblank text `key`. The following [field mappings](../apps/flags/src/worker/listenerSources.ts) can supply both for existing exports.

| Profile | Input fields |
| --- | --- |
| `sql-server-listens` | id, user_id, cms_id, created_utc, progress_percentage |
| `mixpanel-history` | insertId, userId, devoId, eventDate, percentage |
| `r2-observations` | Id, UserId, CmsId, CreatedUtc, ProgressPercentage, CreatedUtcExact, ExtractionSequence, BatchId |
| `sanity-content` | _id, title, series |

Send exact clocks and large identifiers as text. The observation key includes all three ordering fields to retain partial updates. These mappings consume supplied exports. They do not connect directly to a SQL Server socket or call vendor APIs. The source must provide a consistent cutoff and complete pagination.

- Each page has one stable `snapshot` identifier, a `rows` array and optionally a `next` cursor. For R2, use paths relative to the configured prefix. Keep all subsequent objects immutable. HTTPS gets a `cursor` and the first page's `snapshot` on continuation.
- To supply changes, return `delta: true`, `base` equal to the last published watermark, a new `snapshot`, full replacement rows and optional `deleted` keys. Repeat those identifiers on every page. HTTPS receives the prior watermark as `since`. Without a baseline or when forcing a backfill, provide a full snapshot. A legacy chain of plain UUIDs still needs one rollover at 32 generations. For R2, publish a new full manifest before starting that backfill.
- Each page must fit 768 KiB after encoding, with up to 10,000 rows and 40 columns. Use smaller pages for wide records. The Worker checkpoints 16 pages per invocation. An alarm continues staging. Cron handles discovery, failed jobs and commit verification. The 100,000-page job limit and recent cursor checks bound broken pagination.
- Full-refresh model SQL must yield an ordered, unique text key and deterministic results against the selected generations. Use stable UTC cutoffs, avoiding changing clocks during pagination. The Worker reissues the query for each key range, so large joins can be expensive. `pageSize` accepts 1–2,000. Reports have a separate interactive limit of 1,000 rows and 512 KiB.

## Incremental models

Full refresh remains the default. For a deterministic projection, filter or same-key join, opt in with `"incremental": "keyed"`. This example belongs after `listens` in the first registry.

```json
{
  "completed": {
    "kind": "model", "inputs": ["listens"], "everyMinutes": 15,
    "incremental": "keyed", "key": "listen_id",
    "columns": { "listen_id": "TEXT", "user_id": "TEXT" },
    "sql": "SELECT listen_id, user_id FROM listens WHERE progress >= 90"
  }
}
```

All inputs must use the same text key. Project the original key from the left input. The [validator](../apps/flags/src/worker/keyedModels.ts) accepts a limited set of scalar expressions and inner or left joins on that key. It rejects unsupported incremental SQL, including aggregates, windows and clock-dependent expressions. Remove the option to run those as full refreshes.

After the first publication, Waystone selects distinct changed keys from newly verified generations, including tombstones. Each page filters the input relations by those keys before ranking and joining. If a key disappears from the result, the model publishes a tombstone. Model outputs can feed another keyed model. An unchanged generation leaves downstream queries cached within their TTL. A reset, a definition change or a gap beyond the 32 retained ancestry IDs triggers a full model rebuild. A range from the verified baseline to the last verified sequence covers all source deltas independently of the ancestry window. Ordinary source refreshes no longer reset every 32 generations. Predicates reduce the rows entering a join. File pruning and charged bytes depend on the actual storage layout.

## Listener history and snapshot

Start with the [15-minute registry](../apps/flags/examples/listener-lake.json). Replace the warehouse, token and four placeholder URLs. Configure immutable paged exports or change any feed to the R2 contract above. Each feed must offer a complete first export or backfill and then contiguous changes. Every feed needs a page at each cutoff, even when its rows array is empty. Agree on a common cutoff upstream. Waystone pins the four individual watermarks together but cannot verify the clocks of independent producers.

- Use one group per environment. Include the four different profiles exactly once. Configure either or both outputs with the same ordered inputs and interval. A sync of any member advances the entire group. A reset of any member rebuilds all of them. The example report counts distinct people over an inclusive range of Chicago dates. Restrict the range to the retained window.
- The [working index](../apps/flags/src/worker/listenerIncremental.ts) combines SQL Server, Mixpanel history and R2 observations by listen ID. R2 overrides SQL Server with lossless per-field ordering. Mixpanel stays independent. The snapshot groups by person, content and UTC date, picks the highest progress and converts the earliest play to a Chicago reporting day. Changes update old and new groups, metadata changes reach affected groups, and the UTC window ages out even during idle ticks. Count distinct users across the entire weekly or monthly interval. Daily totals cannot be added to get unique people.
- Alchemy binds a separate SQLite Durable Object for the index when the lake is configured. It holds source keys, working values and recent groups with user IDs. Plan access, retention and storage accordingly. Confirm the largest environment fits [the per-object storage limit](https://developers.cloudflare.com/durable-objects/platform/limits/) with headroom for indexes and maintenance. This implementation has no automatic sharding. A replacement export sweeps the old keys. Use deltas for routine refreshes.
- The [publisher](../apps/flags/src/worker/listenerRun.ts) writes the sources and derived rows to the stream, verifies every nonempty generation and then advances all heads together. Until then readers get the last verified results marked stale. An interrupted publication resumes from the saved page. A missing index requires a full backfill.
- Each output has 16 logical partitions. When a dirty partition has accumulated at least its previous size in changes and at least `compactAfterRows` writes (default 8,192), a refresh can replace it from the index. At most one partition per output is replaced per run. New readers skip older rows for that partition. This does not reclaim old Parquet files. Keep physical Iceberg maintenance and its costs in the operating plan.

Studio shows refresh mode, rows published including tombstones, partitions compacted, staged rows and publication time. Group age is measured from refresh start. A 15-minute schedule reports stale after 20 minutes. Measure source lag separately. See [scan measurement](cost.md#measure-warehouse-scans) and [the listener comparison](../apps/flags/test/listener-incremental.test.ts).

## Recovery and evidence

The Durable Object persists a page before sending it. A retry can repeat an ordinal. A generation becomes readable only after a distinct ordinal count verifies the complete range in Iceberg. Readers resolve the latest value per row key, dropping tombstones. A failed run retains the prior head. Investigate errors and resume with a sync. To abandon a bad run and request a full replacement, an administrator can send `{"op":"syncLake","name":"listens","reset":true}` to the environment Studio route. Obsolete generations and discarded jobs remain in Iceberg until external maintenance removes them. Retain all generations referenced by active readers and pin old input definitions where required.

The [tests](../apps/flags/test/lake.test.ts) simulate delayed commits, partial reads, restarts, ambiguous send failures, changes and deletes. `pnpm test:lake-scale` sends 2,902,133 synthetic records to a counting sink. It skips real R2, scheduled delays and SQL execution. The full-size input, 15-minute cadence, publication age, failure recovery, scan cost and cold endpoint latency all require separate measurements on Cloudflare before migration.
