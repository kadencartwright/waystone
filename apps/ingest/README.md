# Waystone ingestion (Waymark)

Waymark collects product events and resolves people across devices. An Effect Worker accepts browser and server batches and sends them straight to private Cloudflare Basin pipelines, which write Zstandard-compressed Parquet into Apache Iceberg tables on R2. An hourly job folds identity claims into people. Alchemy provisions the stack, including its Cloudflare-hosted state.

The output is **seven Iceberg tables**. No PostHog account, separate database, message broker or external service is required at runtime. The PostHog SDK packages are development dependencies for compatibility tests.

| Table                    | Contents                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `waymark.events`         | Source, scoped subject, event UUID, distinct ID, event and receipt timestamps, session, device and event properties |
| `waymark.identity_facts` | One row per claimed link and per real trait change                                                                  |
| `waymark.identities`     | The folded result: versioned profiles, direct links to the current person, and the decision on every fact           |
| `waymark.links`          | Device-to-person links alone, separated from profiles so trait updates never bloat event report joins               |
| `waymark.denials`        | Opt-outs and erasures that every reader must apply                                                                  |
| `waymark.repeats`        | Which events were stored more than once, and up to when that list is complete                                       |
| `waymark.facts`          | Immutable release, exposure and accepted outcome records from the flags Worker                                      |

Two kinds of Durable Object sit beside the event path. Each user who sends traits has a small object with their current values, which ingestion compares against. It copies every change to D1, where [flags read it](../flags/docs/audiences.md#replicas). Each project has one object for its opt-out list and the two hourly jobs. See [where identity lives](docs/identity.md#where-identity-lives).

[Connect the flags Worker](docs/bridge.md) to follow events after a flag exposure, reconcile observed outcomes and preserve attribution across login. Public PostHog-compatible captures only feed analytics. For events that contribute to experiments, use the [product Worker](../flags/README.md) and let its D1 outbox deliver them to ingestion with retry-safe IDs.

Use [resolved_events.sql](sql/resolved_events.sql) in the downstream reader. For example, a visit by `device-a` today can count toward `member-42` after tomorrow's login. The visit keeps its initial distinct ID and attribution. The query also handles duplicate physical deliveries. The link appears after the next hourly fold. See the [reader contract](docs/query.md) for scoping large queries and handling independent table commits.

## Run locally

Install Node 24.11.1 or later in the Node 24 series, pnpm 11.20.0 and `uv`. From the repository root, run `pnpm install --frozen-lockfile` and then `pnpm dev`. The [local stack](../flags/alchemy.dev.ts) builds the console and starts the product and ingestion Workers together. Alchemy manages the [local Iceberg service](../../docs/iceberg.md#run-iceberg-locally), including automatic Python 3.12 and package setup through `uv`. No Cloudflare account is needed.

Open the Alchemy **console** URL for **pilot**. Copy the value of `FLAGSTONE_LOCAL_ADMIN` from `apps/flags/.local/secrets.env` in a private editor. Keep this ignored file out of logs and commits. A fresh pilot gets synthetic events through the SDK and the authenticated Worker bridge. In **Studio → Queries**, run **Event counts · Iceberg** to see committed events. To send more, use the [product SDK](../../README.md#instrument-a-feature) with the local console origin and the **pilot** SDK key. Keep the admin credential separate. The collector requires signed identity operations.

Durable Objects persist under `apps/flags/.alchemy`. The local stream bindings commit Parquet data to `apps/flags/.local/iceberg`. The [pilot walkthrough](../../README.md#run-locally) covers delivery status and dashboards. Use synthetic data only. A local catalog made before the tables changed stops `pnpm dev` with a schema message. Delete `apps/flags/.local/iceberg` and `apps/flags/.alchemy` to start again.

## Disposable checks

Run the following from the repository root for collector-only checks.

```sh
pnpm --filter @waystone/ingest check
pnpm --filter @waystone/ingest demo
pnpm --filter @waystone/ingest bench 12000 1 16
pnpm --filter @waystone/ingest cost
```

The workspace demo submits four events, repeats the request, runs the fold and prints the streams. Expect eight stored events, which readers count as four, and two devices resolving to the same account. It uses local workerd and SQLite with simulated Basin bindings. The [root demo](../../README.md#run-the-disposable-checks) checks both Workers together. Both demos discard their fixtures on exit.

The benchmark arguments are event count, batch size and concurrent clients. It sends roughly 4 KB per event with a login every twenty events. It checks UUID uniqueness and account links, and times one fold. Local timing omits the public network, Cloudflare service quotas and Iceberg commit latency. It cannot establish production capacity.

## Send events

- [Capture API and SDK compatibility](docs/capture.md) covers legacy, v1, gzip, credentials, timestamps, limits and redaction. Tests use `posthog-js` and `posthog-node` with intercepted transport.
- [Browser client](docs/sdk.md) covers the optional first-party script, opt-in, SPA pageviews, batching, retry, identify and logout.
- [Identity and delivery](docs/identity.md) covers links, traits, disputes, server-signed identity operations, the hourly fold and recovery.

Prefer opaque, stable account IDs and a UUID per event. Use `$identify` to connect a device to its authenticated account and reset the client at logout. For untrusted clients, enable signed identity and send mutations through your own backend. The public write key only routes data. Anyone who has it can submit events.

## Operate

Follow the [deployment guide](docs/deploy.md) for credentials, Alchemy setup and a synthetic test against the Iceberg tables. Run that test before forwarding production traffic. The stack provisions billable resources. Nothing in the offline commands changes a PostHog project or imports its history.

The standalone ingestion [cost model](docs/cost.md) targets at least a tenfold reduction against paid event capture and identification. At an illustrative 60 million events and $4,000 baseline, it estimates about $92 per month with two events per request and a year of accumulated storage. Supply your own traffic, byte, profile and spend assumptions with `pnpm --filter @waystone/ingest cost events=60000000 baselineUsd=4000`. Measure a shadow deployment before treating the estimate as a budget.

The largest uncertain input is how much data each hourly fold scans. The ingestion model covers the event and identity paths. Include the separate facts stream, analytical scans, extra D1 writes and shared account allowances in a full Waystone budget.
