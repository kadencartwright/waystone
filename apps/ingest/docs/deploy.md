# Deploy Waystone ingestion on Cloudflare

Use a Workers Paid account with R2 enabled, a workers.dev subdomain, and room for six [Basin streams, sinks and pipelines](https://developers.cloudflare.com/basin-pipelines/platform/limits/) per stage. Use Node 24.11.1 or later in the Node 24 series. The Worker, SQLite Durable Objects, Basin and R2 all run in that account.

## Configure the deployment

1. Run `pnpm install --frozen-lockfile` and `pnpm --filter @waystone/ingest check` at the Waystone root. The infrastructure test builds the [Alchemy resource graph](../../../packages/infra/src/ingestion.ts) offline. It checks binding targets, schema, SQL and deployment order.
2. Set up Alchemy with `pnpm --filter @waystone/ingest exec alchemy profile edit --add Cloudflare`. Choose the target account and allow management of Workers, D1, Durable Objects, Secrets Store, R2, Basin Catalog and Pipelines. In CI use `CLOUDFLARE_ACCOUNT_ID` and `CLOUDFLARE_API_TOKEN`.
3. Create a separate [R2 account API token](https://developers.cloudflare.com/basin-pipelines/getting-started/) with **Admin Read & Write** for the catalog and sinks. Use its token value. Keep it out of clients and the ingestion Worker. Create a second, [read-only query token](https://developers.cloudflare.com/basin-sql/query-data/#authentication) for the Worker's hourly identity fold and account erasure.
4. Copy `apps/ingest/.env.example` to `apps/ingest/.env` and restrict access to the file, or inject the variables directly through your deployment environment.

| Variable              | Value                                                                                                                                                                                                           |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ALCHEMY_STAGE`       | Stable deployment name such as `prod`. Changing stages creates a separate lake and separate profiles.                                                                                                           |
| `BASIN_CATALOG_TOKEN` | The R2 account token value from step 3.                                                                                                                                                                         |
| `BASIN_SQL_TOKEN`     | The read-only query token from step 3. Alchemy uploads it as a Worker secret.                                                                                                                                   |
| `PROJECTS`            | Single-line JSON array of project configurations. Alchemy validates this before deployment and uploads it as a Worker secret. Keep it below [5 KB](https://developers.cloudflare.com/workers/platform/limits/). |

Use independent, high-entropy values for each key. For example, generate each with `openssl rand -hex 32`. Only the project write key (`key`) belongs in public clients. Keep `adminKey` on trusted systems. A project ID must stay stable across write-key rotations. Use exact origins without trailing slashes. A browser origin allowlist cannot authenticate a server caller. For sensitive identity changes, configure `requireSignedIdentity` with a server-held `adminKey`.

For integrated environments set `bridgeKey` to the same project-specific secret configured at the sending Worker. Follow the [bridge guide](bridge.md). An omitted bridge credential disables internal delivery to that project. Public profile changes remain possible in unsigned mode, so keep `requireSignedIdentity` enabled for production applications.

## Provision the stack

Run from the repository root in an interactive shell.

```sh
pnpm --filter @waystone/ingest run plan
pnpm --filter @waystone/ingest run deploy
```

Both commands contact Cloudflare. Even a first plan can bootstrap the dedicated `waystone-ingest-alchemy-state` Worker, Durable Object and Secrets Store entries. For CI, provision the store first with `pnpm --filter @waystone/ingest exec alchemy state bootstrap`. Restrict access to state, logs and deployment credentials. The state store encrypts records at rest with a key held in Cloudflare Secrets Store. Keep the deployment state Worker and its secrets intact.

Record the Worker name and URL, bucket, catalog URI, warehouse and pipeline names printed on deploy. The Worker serves `/waymark.js` and receives event traffic. Its Basin streams disable public HTTP ingestion. The six [catalog sinks](https://developers.cloudflare.com/basin-pipelines/sinks/available-sinks/r2-data-catalog/) create their own tables using Zstandard-compressed Parquet. Leave the table names unused in the target catalog before deployment.

## Verify an isolated project

Create a separate test project in `PROJECTS` with a unique ID, unique keys and unsigned identification enabled for this example. Set `WAYMARK_URL` to the deployed origin and `WAYMARK_TEST_KEY` to its public write key. This command writes two synthetic events. Run it again unchanged to check retries.

```sh
curl --fail-with-body "$WAYMARK_URL/i/v0/e/" \
  -H 'Content-Type: application/json' \
  -H "X-Project-Key: $WAYMARK_TEST_KEY" \
  --data-binary @- <<'JSON'
{"batch":[
  {"event":"probe","uuid":"91ce30ad-6cdb-4639-a3ba-bf62c4438491","distinct_id":"probe-device"},
  {"event":"$identify","uuid":"d208105b-f7ea-4ab8-a255-0171fe14b183","distinct_id":"probe-account","properties":{"$anon_distinct_id":"probe-device","$set_once":{"source":"smoke-test"}}}
]}
JSON
```

Allow at least one 300-second roll interval for each pipeline, then fold the identity facts without waiting for the hour. The first call prepares the tables. Run it again after another roll interval until it reports `folded`.

```sh
curl --fail-with-body -X POST "$WAYMARK_URL/admin/fold" -H "Authorization: Bearer $WAYMARK_TEST_ADMIN_KEY"
```

In Basin SQL, substitute the test project ID and check the event IDs and the link for `probe-device`. Verify the private facts stream separately with a test release from a connected flags environment.

```sql
SELECT uuid, event, distinct_id, received_at_ms
FROM waymark.events
WHERE project_id = 'example' AND distinct_id IN ('probe-device', 'probe-account')
ORDER BY received_at_ms;

SELECT distinct_id, person_id, kind, status, version
FROM waymark.identities
WHERE project_id = 'example' AND distinct_id IN ('probe-device', 'probe-account')
ORDER BY version;
```

A successful HTTP response alone cannot verify an Iceberg commit. Compare the tables against a known batch before directing production traffic here. Use the [bridge reconciliation queries](bridge.md) for the facts table. Watch application errors, the `identity_fold` and `repeats` log lines of each hour, the data scanned by its queries, Basin input and output rates, dropped records and sink errors. The ingestion Worker disables invocation logs to avoid storing URLs with query parameters. Investigate any sustained gap between accepted events and sink output.

A new table can be missing at first. Right after one trial deployment Basin SQL answered 404 for all of them. Thirty seconds after another they were there, without a row. The hourly jobs therefore write one inert row to `identities`, `links`, `denials` and `repeats` on their first run.

### Unknown until the first live deployment

Local checks cannot answer these. The [trial](../../trial/README.md) deploys a disposable copy and measures each one.

- Whether Basin SQL accepts every query. All of them run on a local DataFusion engine, which Basin builds on.
- How long a user's object takes to answer when warm, just woken, and idle for a day or more. Flag evaluation waits for it. Cloudflare publishes no figure.
- How much data one fold scans as the tables grow, and whether Basin's managed compaction keeps up with them.
- At what size Basin SQL starts refusing window functions. It estimates their memory first and answers 400 when it wants too much. Cloudflare publishes no threshold. The fold and every report over events use them.

## Changes and retention

- Alchemy protects the declared resources against deletion and replacement. Treat stream schema, sink destination and SQL changes as migrations. Add versioned resources, verify delivery, drain the old writer and switch consumers before retiring old resources.
- The pinned provider treats sink credentials as write-only. Updating the environment variable alone cannot rotate credentials already held by a sink. Coordinate a new sink and destination table before revoking an old token.
- Compaction and snapshot expiration are enabled at catalog level. Snapshot expiration removes old table versions. It does not impose an event-retention window. Avoid R2 expiry rules that remove objects referenced by Iceberg. Apply your data deletion and retention requirements through an Iceberg-aware process.
- Warehouse access covers all projects in that lake. Use separate stages or accounts where reader isolation is required.
