# Cloudflare deployment

Local verification needs no cloud access. Deployment provisions billable resources. Use an isolated stage and review the plan first. Planning can bootstrap cloud-hosted Alchemy state.

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm run configure init staging
```

The initializer creates `apps/flags/.env` with restricted permissions and refuses to overwrite it. Back up the generated secrets. Retain existing secrets, state and stage when upgrading. The project and bridge registries share an environment ID and independent signing and erasure credentials. Keep the internal placeholder origin. Capture runs in the flags Worker.

Set `BASIN_CATALOG_TOKEN` for catalog provisioning and `BASIN_SQL_TOKEN` for read access. The stack creates two pipelines for events and changes. Set `WAYSTONE_DATASETS=true` for the optional third pipeline. Configure `WAYSTONE_LAKE` for interactive SQL and `WAYSTONE_SOURCES` for external sources.

Authenticate Alchemy, then check the local configuration and inspect the plan before deploying.

```sh
pnpm run configure check
pnpm --filter @waystone/flags run plan --stage staging
pnpm --filter @waystone/flags run deploy --stage staging
```

Sign in to the flags Worker with the owner credential and environment `staging`. Create individual team credentials and [require approvals](../apps/flags/docs/governance.md). The server SDK key is available from **SDK key**. Use short-lived, origin-bound browser sessions.

## Studio deployment

Set `WAYSTONE_LAKE` to query the ingestion catalog directly in **Studio → Queries**. Follow the [Iceberg connection and verification steps](iceberg.md#query-existing-iceberg-tables). To publish additional warehouse datasets, configure the [private Iceberg pipeline](iceberg.md#configure-a-staging-project).

The flags stack includes a SQLite Durable Object binding named `STUDIO`. Migration `0065_shared_capture.sql` lets Studio reference each pending export until delivery or expiry transfers the payload to Studio. For local visual reports on already delivered or directly ingested data, use [a bounded lake backfill](sources.md). Interactive Iceberg SQL skips this projection.

Every minute the Worker records the highest committed Studio queue ID. It drains up to 12 pages of 200 rows or 1 MiB each per environment through that ID, then checks sources and models for scheduled refresh. Scheduled dashboard delivery uses the same cutoff. Later arrivals wait for the next minute. Earlier undelivered rows still block model refresh and trigger delivery retries. Monitor `SELECT env, count(*) FROM studio_queue GROUP BY env`, scheduled job errors and the timestamps in **Studio → Warehouse**. A successful delivery to the lake does not confirm a successful Studio refresh. Check that a new synthetic capture appears once in `events` and an accepted exposure appears once in `experiment_facts`.

The local projection expires built-in events and facts after 90 days. Iceberg keeps its own history. Pending queue data, imported rows, materialized models, saved definitions and dashboards have separate lifetimes. Include them in your erasure and access policies. Keep upstream exports scoped to the correct project and review dashboard output before sharing it with the team.

## Worker diagnostics

Use the incident ID returned in `X-Waystone-Incident` on a flags API 5xx to find the matching `waystone_request_failed` record. It includes a route category, status and bounded error classification. Search for `waystone_schedule_failed` to identify a failed cron job and its reason categories. The Worker excludes request and upstream bodies, URLs, credentials, thrown messages and stack traces from these records. Inspect the affected queue or Studio source status to narrow down the cause. The shared Alchemy declaration controls persistence in the stack. Check account retention, permissions and spend before enabling additional logs.

## Acceptance and recovery

- Publish the sharing pilot, use the [SDK example](../README.md#instrument-a-feature) with a synthetic account, then check **Event catalog → Recent activity** and **Lake delivery**. Confirm one enrollment and one conversion. Keep this separate from any current assignment provider.
- Inspect the events and changes tables after their independent commit intervals. Compare logical event and fact IDs for your project. The release version links to `GET /v1/staging/history/{version}`. Compare D1 with the accepted facts and [offline replay](shadow.md) after the attribution window and grace period.
- Cron drains up to 32 batches per lane per minute per connected environment. Each request carries at most 100 rows and roughly 768 KiB. Manual drains attempt eight batches per lane. The queue leases records for 60 seconds. Lost acknowledgements can produce duplicate physical deliveries. Readers deduplicate by source and event ID or by fact ID.
- Transient failures use backoff and stop after 12 attempts. A rejected batch with HTTP 400, 409, 413 or 422 is retried one row at a time so unrelated records can progress. Individual permanent failures stay stopped in D1. Investigate erased identities, payloads, credentials and destination configuration before choosing **Retry failed rows**. An existing device claim takes precedence over a conflicting link.
- New writes accepted **without a configured bridge** share a rolling buffer per environment across both lanes. It retains the latest 64 MiB of payloads, including a 256-byte allowance per row. Eviction occurs at insert time. Cron also clears disconnected rows older than 72 hours in batches of 5,000. Check `standaloneBuffer.evicted` on `GET /v1/staging/exports` before connecting. The cumulative count covers both limits. Evicted rows cannot be replayed from the outbox. Studio, capture receipts and experiment reports have independent retention. Configure the bridge before the first event for complete lake history. An unconnected environment keeps its traits in the flags Worker's own objects. Connecting it switches targeting to ingestion's objects, which start with whatever the buffer still holds. Send the traits that matter again after connecting.
- Existing rows predating migration `0062`, all writes accepted with a configured bridge and retries already leased by a collector remain durable, including during outages. Adding a bridge lets the collector drain surviving buffered rows. Monitor oldest pending time, stops, D1 capacity, scheduled job errors, the product append backlog and discrepancies in Basin. Flag evaluation does not depend on the lake. It does call one `Profile` object when the release asks about a stored trait the application did not send, and returns 503 if that object cannot answer. A full or unavailable D1 database can interrupt remote operations. Set capacity and retention alerts before a traffic ramp.
- Product receipts are eligible for deletion after 72 hours. Preview samples expire after seven days and audience membership on its version or window deadline. Stored traits have no expiry. They last until they are unset or the account is erased. Evaluation history is optional. Pending outbox payloads include actor identifiers and sanitized properties until acknowledged or evicted from the standalone buffer. Enrollment, review, release history and lake records have separate lifetimes. Limit database and warehouse access and set retention policies for each store. [Operational account cleanup](privacy.md) leaves committed Iceberg history, independent exports and backups intact. Historical reports can still include the account.

## Production boundaries

Measure traffic distribution, payload size, queue recovery, D1 storage, CPU and scan volume in your own deployment. The [cost calculator](cost.md) is a model. Local verification exercises workerd, SQLite, the flags Worker, the console and simulated stream acknowledgements. It cannot validate live Iceberg commits, account limits, edge networking or production cost. The [trial](../apps/trial/README.md) deploys a disposable copy that measures those.
