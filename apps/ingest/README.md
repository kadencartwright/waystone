# Waystone ingestion (Waymark)

Waymark collects product events and resolves people across devices. An Effect Worker accepts browser and server batches. A SQLite-backed Durable Object for each project commits identity changes, event IDs and pending deliveries together. Three private Cloudflare Basin pipelines write Zstandard-compressed Parquet into Apache Iceberg tables on R2. Alchemy provisions the stack, including its Cloudflare-hosted state.

The output is **three Iceberg tables**. No PostHog account, separate database, message broker or external service is required at runtime. The PostHog SDK packages are development dependencies for compatibility tests.

| Table                | Contents                                                                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `waymark.events`     | Source, scoped subject, event UUID, original distinct ID, person ID at capture, event and receipt timestamps, session, device, event properties and identity status |
| `waymark.identities` | Versioned profile snapshots and direct links from anonymous IDs and aliases to the current canonical person                                                         |
| `waymark.facts`      | Immutable release, exposure and accepted outcome records from the flags Worker                                                                                      |

[Connect the flags Worker](docs/bridge.md) to follow events after a flag exposure, reconcile observed outcomes and preserve attribution across login. Public PostHog-compatible captures only feed analytics. For events that contribute to experiments, use the [product Worker](../flags/README.md) and let its D1 outbox deliver them to ingestion with retry-safe IDs.

Use [resolved_events.sql](sql/resolved_events.sql) in the downstream reader. For example, a visit by `device-a` today can count toward `member-42` after tomorrow's login. The visit keeps its initial distinct ID and attribution. The query also handles duplicate physical deliveries. See the [reader contract](docs/query.md) for scoping large queries and handling independent table commits.

## Try it offline

Use Node 24.11.1 or later in the Node 24 series and npm. Install from the Waystone root and run these examples in `apps/ingest`.

```sh
npm run check
npm run demo
npm run bench -- 12000 1 16
npm run cost
```

The demo submits four events, repeats the request, then prints the current profile and both streams. Expect four accepted events, four duplicates on replay and two devices resolving to the same account. It uses local workerd and SQLite with simulated Basin bindings. No credentials or cloud resources are needed.

Run `npm run dev` to try your own **synthetic** batches. The collector listens on `http://127.0.0.1:8787` by default. Set `PORT` to change it. The public key is `demo-write-key`. Local SQLite state persists under `.local/dev`. Miniflare simulates stream acceptance without creating Iceberg files.

```sh
curl -fsS http://127.0.0.1:8787/batch/ \
  -H 'X-Project-Key: demo-write-key' \
  -d '{"batch":[{"event":"visit","distinct_id":"device-7","uuid":"test-1"},{"event":"$identify","distinct_id":"acct-5","uuid":"test-2","properties":{"$anon_distinct_id":"device-7"}}]}'
```

The benchmark arguments are event count, batch size and concurrent clients. It sends roughly 4 KB per event with a login every twenty events. It checks UUID uniqueness, account links and complete drainage. Local timing omits the public network, Cloudflare service quotas and Iceberg commit latency. It cannot establish production capacity.

## Send events

- [Capture API and SDK compatibility](docs/capture.md) covers legacy, v1, gzip, credentials, timestamps, limits and redaction. Tests use `posthog-js` and `posthog-node` with intercepted transport.
- [Browser client](docs/sdk.md) covers the optional first-party script, opt-in, SPA pageviews, batching, retry, identify and logout.
- [Identity and delivery](docs/identity.md) covers merge conflicts, late events, server-signed identity operations, profile updates, deduplication, storage limits and recovery.

Prefer opaque, stable account IDs and a UUID per event. Use `$identify` to connect a device to its authenticated account and reset the client at logout. For untrusted clients, enable signed identity and send mutations through your own backend. The public write key only routes data. Anyone who has it can submit events.

## Operate

Follow the [deployment guide](docs/deploy.md) for credentials, Alchemy setup and a synthetic test against the Iceberg tables. Run that test before forwarding production traffic. The stack provisions billable resources. Nothing in the offline commands changes a PostHog project or imports its history.

The standalone ingestion [cost model](docs/cost.md) targets at least a tenfold reduction against paid event capture and identification. At an illustrative 60 million events and $4,000 baseline, it estimates about $257 per month with two events per request and a year of accumulated storage. Supply your own traffic, byte, profile and spend assumptions with `npm run cost -- events=60000000 baselineUsd=4000`. Measure a shadow deployment before treating the estimate as a budget.

The ingestion model covers the event and identity paths. Include the separate facts stream, analytical scans, extra D1 writes and shared account allowances in a full Waystone budget.
