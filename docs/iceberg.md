# Publishing warehouse datasets to Iceberg

Studio can publish paged exports and model results to the same R2 catalog as the three ingestion tables. The [Alchemy resources](../apps/flags/infra-lake.ts) create a private stream, a landing bucket and a Parquet sink for `waymark.datasets`. Each record has a project, dataset, generation, ordinal, row key, JSON payload and deletion bit. This shared physical schema permits independent logical schemas. JSON extraction and ranking add query cost. Measure that cost before selecting a production layout.

## Configure a staging project

Use the [deployment guide](deploy.md) to create the isolated ingestion stack first. Configure the flags stack with the following settings.

| Setting | Value |
| --- | --- |
| `WAYSTONE_LAKE_BUCKET` | Existing R2 catalog bucket name from the ingestion stack. Omit for the standalone local path. |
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
- To supply changes, return `delta: true`, `base` equal to the last published watermark, a new `snapshot`, full replacement rows and optional `deleted` keys. Repeat those identifiers on every page. HTTPS receives the prior watermark as `since`. Without a baseline, after 32 generations or when forcing a backfill, provide a full snapshot. For R2, publish a new full manifest before starting that backfill.
- Each page must fit 768 KiB after encoding, with up to 10,000 rows and 40 columns. Use smaller pages for wide records. The Worker checkpoints 16 pages per invocation. An alarm continues staging. Cron handles discovery, failed jobs and commit verification. The 100,000-page job limit and recent cursor checks bound broken pagination.
- Model SQL must yield an ordered, unique text key and deterministic results against the selected generations. Use stable UTC cutoffs, avoiding changing clocks during pagination. The Worker reissues the query for each key range, so large joins can be expensive. `pageSize` accepts 1–2,000. Reports have a separate interactive limit of 1,000 rows and 512 KiB.

## Recovery and evidence

The Durable Object persists a page before sending it. A retry can repeat an ordinal. A generation becomes readable only after a distinct ordinal count verifies the complete range in Iceberg. Readers resolve the latest value per row key, dropping tombstones. A failed run retains the prior head. Investigate errors and resume with a sync. To abandon a bad run and request a full replacement, an administrator can send `{"op":"syncLake","name":"listens","reset":true}` to the environment Studio route. Obsolete generations and discarded jobs remain in Iceberg until external maintenance removes them. Retain all generations referenced by active readers and pin old input definitions where required.

The [tests](../apps/flags/test/lake.test.ts) simulate delayed commits, partial reads, restarts, ambiguous send failures, changes and deletes. `npm run test:lake-scale` sends 2,902,133 synthetic records to a counting sink. It skips real R2, scheduled delays and SQL execution. The full-size input, 15-minute cadence, publication age, failure recovery, scan cost and cold endpoint latency all require separate measurements on Cloudflare before migration.
