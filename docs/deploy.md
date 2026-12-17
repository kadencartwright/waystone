# Paired Cloudflare deployment

Local verification needs no cloud access. The steps below provision billable services. Use an isolated staging account or stage first. The [ingestion prerequisites](../apps/ingest/docs/deploy.md) cover Cloudflare permissions, R2, catalog credentials, Basin and Alchemy state. The two stacks pin their respective Alchemy provider versions in the workspace lockfile.

## Create a project pair

Start at the repository root. The example uses one environment called `staging` and the same Alchemy stage on both stacks. A deployment pair belongs to one tenant. An additional environment needs its own ingestion project and bridge secret. Use separate deployment pairs for independent storage and administrative boundaries.

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm run configure init staging
```

The initializer creates `apps/ingest/.env` and `apps/flags/.env` with restricted permissions. It generates independent credentials, connects the project IDs, enables signed identity and refuses to overwrite either file. It does not contact Cloudflare. Back up the values in a secret manager. For existing deployments retain the original secrets, state and stage. Configure these variables directly if deploying through CI.

| File | Variable | Purpose |
| --- | --- | --- |
| Both | `ALCHEMY_STAGE` | Stable infrastructure stage |
| Ingestion | `BASIN_CATALOG_TOKEN` | R2 account token used to provision private catalog sinks |
| Ingestion | `BASIN_SQL_TOKEN` | Read-only Basin SQL token for the hourly identity fold and account erasure |
| Ingestion | `PROJECTS` | JSON array with `id`, public `key`, identity signing `adminKey`, independent `bridgeKey`, optional `erasureKey`, `requireSignedIdentity` and optional allowed browser `origins` |
| Flags | `ADMIN_TOKEN` | Bootstrap owner credential. Rotation changes derived SDK keys and invalidates browser sessions. |
| Flags | `UNIT_SECRET` | Stable pseudonymization and encryption key. Replacing it breaks attribution, audience lookup and stored preview decryption. |
| Flags | `WAYSTONE_BRIDGES` | JSON object keyed by environment with `origin` and `key` matching that project's `bridgeKey`, plus a matching `erasureKey` for operational deletion |
| Flags | `WAYSTONE_INGEST_WORKER` | Name of the deployed ingestion Worker. Flags call it through a service binding, so both Workers must share an account. Required with any bridge. |
| Flags | `WAYSTONE_INGEST_DATABASE` | Name of the D1 database deployed with ingestion. Flags read the stored traits of connected environments from its replicas. Required with any bridge. |
| Flags | `WAYSTONE_LAKE` | [Iceberg registry](iceberg.md#query-existing-iceberg-tables) with a warehouse and Basin SQL token per environment. Required for interactive SQL. |
| Flags | `WAYSTONE_SOURCES` | Optional [Studio source registry](sources.md) with per-environment read credentials. Keep it secret. |
| Flags | `WAYSTONE_OBSERVABILITY` | Optional boolean, default `true`. Persist application diagnostics with invocation logging disabled. Use `false` to opt out of persistent logs. |
| Flags | `WEBHOOK_HOSTS` | Optional comma-separated HTTPS webhook host allowlist |

## Deploy ingestion, then flags

1. Authenticate Alchemy and supply both Basin tokens in the ingestion file. If using public browser ingestion, set the exact app origins in `PROJECTS`. The public write key routes events and carries no proof of identity.
2. Inspect and deploy the ingestion plan. Even planning can bootstrap cloud-hosted Alchemy state.

```sh
pnpm --filter @waystone/ingest run plan --stage staging
pnpm --filter @waystone/ingest run deploy --stage staging
```

3. Replace `https://replace-with-ingest-origin.invalid` in the flags file with the returned HTTPS origin, without path or trailing slash, and set `WAYSTONE_INGEST_WORKER` and `WAYSTONE_INGEST_DATABASE` to the returned `worker` and `database` names. The flags Worker binds that script and sends captures, consent and erasures over the binding. They never travel over the public address. Cloudflare documents error 1042 for a plain fetch between two Workers on one zone.
4. Check both local files and inspect the flags plan. The checker verifies the registry shape, key separation, shared bridge, project identity requirement and stage. It neither evaluates credentials with Cloudflare nor tests connectivity.

```sh
pnpm run configure check
pnpm --filter @waystone/flags run plan --stage staging
pnpm --filter @waystone/flags run deploy --stage staging
```

5. Sign in to the flags Worker with the owner credential and environment `staging`. Create individual team credentials and [require approvals](../apps/flags/docs/governance.md). The server SDK key is available from **SDK key**. Use short-lived, origin-bound browser sessions.

## Studio deployment

Set `WAYSTONE_LAKE` to query the ingestion catalog directly in **Studio → Queries**. Follow the [Iceberg connection and verification steps](iceberg.md#query-existing-iceberg-tables). To publish additional warehouse datasets, configure the [private Iceberg pipeline](iceberg.md#configure-a-staging-project).

The flags stack includes a SQLite Durable Object binding named `STUDIO`. D1 migration `0008_studio.sql` copies pending exports into a separate queue and captures new ones. For local visual reports on already delivered or directly ingested data, use [a bounded lake backfill](sources.md). Interactive Iceberg SQL skips this projection.

Every minute the Worker records the highest committed Studio queue ID. It drains up to 12 pages of 200 rows or 1 MiB each per environment through that ID, then checks sources and models for scheduled refresh. Scheduled dashboard delivery uses the same cutoff. Later arrivals wait for the next minute. Earlier undelivered rows still block model refresh and trigger delivery retries. Monitor `SELECT env, count(*) FROM studio_queue GROUP BY env`, scheduled job errors and the timestamps in **Studio → Warehouse**. A successful delivery to the lake does not confirm a successful Studio refresh. Check that a new synthetic capture appears once in `events` and an accepted exposure appears once in `experiment_facts`.

The local projection expires built-in events and facts after 90 days. Iceberg keeps its own history. Pending queue data, imported rows, materialized models, saved definitions and dashboards have separate lifetimes. Include them in your erasure and access policies. Keep upstream exports scoped to the correct project and review dashboard output before sharing it with the team.

## Worker diagnostics

Use the incident ID returned in `X-Waystone-Incident` on a flags API 5xx to find the matching `waystone_request_failed` record. It includes a route category, status and bounded error classification. Search for `waystone_schedule_failed` to identify a failed cron job and its reason categories. The Worker excludes request and upstream bodies, URLs, credentials, thrown messages and stack traces from these records. Inspect the affected queue or Studio source status to narrow down the cause. The shared Alchemy declaration controls persistence in both stacks. Check account retention, permissions and spend before enabling additional logs.

## Acceptance and recovery

- Publish the sharing pilot, use the [SDK example](../README.md#instrument-a-feature) with a synthetic account, then check **Event catalog → Recent activity** and **Lake delivery**. Confirm one enrollment and one conversion. Keep this separate from any current assignment provider.
- Inspect all six tables after their independent commit intervals. Run the [reconciliation queries](../apps/ingest/docs/bridge.md), restricted to your project. The release version links to `GET /v1/staging/history/{version}`. Compare D1 with the accepted facts and [offline replay](shadow.md) after the attribution window and grace period.
- Cron drains up to 32 batches per lane per minute per connected environment. Each request carries at most 100 rows and roughly 768 KiB. Manual drains attempt eight batches per lane. The queue leases records for 60 seconds. Lost acknowledgements can produce duplicate physical deliveries. Readers deduplicate by source and event ID or by fact ID.
- Transient failures use backoff and stop after 12 attempts. A rejected batch with HTTP 400, 409, 413 or 422 is retried one row at a time so unrelated records can progress. Individual permanent failures stay stopped in D1. Investigate erased identities, payloads, credentials and destination configuration before choosing **Retry failed rows**. A disputed device claim is delivered normally and refused by the [hourly fold](../apps/ingest/docs/identity.md#links).
- New writes accepted **without a configured bridge** share a rolling buffer per environment across both lanes. It retains the latest 64 MiB of payloads, including a 256-byte allowance per row. Eviction occurs at insert time. Cron also clears disconnected rows older than 72 hours in batches of 5,000. Check `standaloneBuffer.evicted` on `GET /v1/staging/exports` before connecting. The cumulative count covers both limits. Evicted rows cannot be replayed from the outbox. Studio, capture receipts and experiment reports have independent retention. Configure the bridge before the first event for complete lake history. An unconnected environment keeps its traits in the flags Worker's own objects. Connecting it switches targeting to ingestion's objects, which start with whatever the buffer still holds. Send the traits that matter again after connecting.
- Existing rows predating migration `0062`, all writes accepted with a configured bridge and retries already leased by a collector remain durable, including during outages. Adding a bridge lets the collector drain surviving buffered rows. Monitor oldest pending time, stops, D1 capacity, scheduled job errors, the hourly `identity_fold` log line and discrepancies in Basin. Flag evaluation does not depend on the lake. It does call one `Profile` object when the release asks about a stored trait the application did not send, and returns 503 if that object cannot answer. A full or unavailable D1 database can interrupt remote operations. Set capacity and retention alerts before a traffic ramp.
- Product receipts are eligible for deletion after 72 hours. Preview samples expire after seven days and audience membership on its version or window deadline. Stored traits have no expiry. They last until they are unset or the account is erased. Evaluation history is optional. Pending outbox payloads include actor identifiers and sanitized properties until acknowledged or evicted from the standalone buffer. Enrollment, review, release history and lake records have separate lifetimes. Limit database and warehouse access and set retention policies for each store. [Operational account cleanup](privacy.md) leaves committed Iceberg history, independent exports and backups intact. Historical reports can still include the account.

## Production boundaries

Measure traffic distribution, payload size, queue recovery, D1 storage, CPU and scan volume in your own deployment. The [cost calculator](cost.md) is a model. Local verification exercises workerd, SQLite, both Worker handlers, the console and simulated stream acknowledgements. It cannot validate live Iceberg commits, account limits, edge networking or production cost. The [trial](../apps/trial/README.md) deploys a disposable copy that measures those.
