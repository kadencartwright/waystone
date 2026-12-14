# Infrastructure budget

Run `pnpm --filter @waystone/ingest cost` for the rounded example below. Each input in the output is an override. Supply the total for **events plus identified-event processing** over the same period, excluding replay, flags and other products. The comparator is an input because accounts have different tiers, credits and billing reset dates. PostHog describes its [event pricing](https://posthog.com/docs/billing/what-you-pay-for-per-event) and [free allowance](https://posthog.com/product-analytics/pricing). The 10× target only applies to a paid workload. A free PostHog project cannot save money on a paid Workers plan.

```sh
pnpm --filter @waystone/ingest cost events=60000000 baselineUsd=4000
pnpm --filter @waystone/ingest cost eventsPerRequest=1
pnpm --filter @waystone/ingest cost eventsPerRequest=1 bytesPerEvent=16000 monthsStored=36 identityWrites=1
```

The first two examples estimate $257.31 and $333.81 per 30 days. Both fit within a $400 budget. The third deliberately exceeds the budget. The calculator reports a full line-item breakdown and a boolean `meetsTarget`. These are projections for ingestion, identity processing and storage. They exclude engineering, on-call, migration, taxes, downstream compute, other PostHog products and extraordinary retry or abuse traffic.

## What drives the estimate

| Input                  | Default assumption                                                                                                                                                                                                                               |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Capture traffic        | 60M events in 30 days, two events per request, 5 ms of Worker CPU per request                                                                                                                                                                    |
| Durable Object compute | Six continuously active objects, 3.5M alarms across projects                                                                                                                                                                                     |
| SQLite                 | One receipt insert and one expiry per event, one outbox insert and delete per request, four checkpoint and alarm writes per drain, 0.15 additional profile and index writes per event, 100 row reads per event, 10 GB stored across all projects |
| Streams                | 5,000 uncompressed bytes per event across **both** streams, including average profile and link output, envelope fields, escaping and replay                                                                                                      |
| R2                     | Twelve months accumulated at 35% of uncompressed volume, 1.2M Class A operations and four times that many Class B operations per month                                                                                                           |
| Catalog                | 1.5M operations, compaction of the equivalent of one month of input bytes and 1.2M objects                                                                                                                                                       |
| Analytics queries      | Zero by default. Add `scansGB` for compressed Basin SQL scans                                                                                                                                                                                    |

A profile lookup alone creates no identity row. The fraction of identified traffic does not equal the profile write rate. Profile changes emit full snapshots. Estimate `identityWrites` from measured SQLite row writes including link indexes. Frequent large profile updates can increase both SQLite writes and stream bytes.

The model assumes the platform gets the account's included quotas. Shared account usage, a large number of individual event requests, bigger payloads, poor compression, a growing event history and backlog can move actual spend higher. The retention horizon is an input to the estimate. The deployment retains events until an Iceberg-aware process removes them. Snapshot expiration does not delete current records.

## Rate sources

Checked December 13, 2026. The model rounds excess request and object counts up to million-unit blocks. It uses the higher announced R2 Standard storage rate of $0.0185 per GB-month, even for accounts that still qualify for $0.015. Check new rates before budgeting.

- [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/) covers the plan, requests and CPU.
- [SQLite-backed Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) covers RPC, alarms, duration, rows and storage. Deletes and alarm writes count.
- [Basin](https://developers.cloudflare.com/basin/platform/pricing/) covers SQL transforms, uncompressed Iceberg delivery, catalog operations, compaction and optional queries.
- [R2 Standard](https://developers.cloudflare.com/r2/pricing/) covers object operations and storage.

## Validate in a shadow deployment

Record account usage before the trial. Mirror a representative set of requests with stable UUIDs into a separate test project. Include peak hours and a normal weekday. Compare receipt totals to both Iceberg tables after the roll interval. Check warnings, identity changes, missed UUIDs, stale backlog, object sizes, alarm counts, Worker CPU, storage and billed SQLite rows. Subtract unrelated account usage, then extrapolate measured rates to 30 days and enter them into the calculator. Recheck monthly as retention and identity history accumulate.
