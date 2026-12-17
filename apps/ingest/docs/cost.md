# Infrastructure budget

Run `pnpm --filter @waystone/ingest cost` for the rounded example below. Each input in the output is an override. Supply the total for **events plus identified-event processing** over the same period, excluding replay, flags and other products. The comparator is an input because accounts have different tiers, credits and billing reset dates. PostHog describes its [event pricing](https://posthog.com/docs/billing/what-you-pay-for-per-event) and [free allowance](https://posthog.com/product-analytics/pricing). The 10× target only applies to a paid workload. A free PostHog project cannot save money on a paid Workers plan.

```sh
pnpm --filter @waystone/ingest cost events=60000000 baselineUsd=4000
pnpm --filter @waystone/ingest cost eventsPerRequest=1
pnpm --filter @waystone/ingest cost eventsPerRequest=1 bytesPerEvent=16000 monthsStored=36 foldScanGB=100
```

The first two examples estimate $92.55 and $108.30 per 30 days. Both fit within a $400 budget. The third deliberately exceeds the budget. The calculator reports a full line-item breakdown and a boolean `meetsTarget`. These are projections for ingestion, identity processing and storage. They exclude engineering, on-call, migration, taxes, downstream compute, other PostHog products and extraordinary retry or abuse traffic.

## What drives the estimate

| Input             | Default assumption                                                                                                                                                                                                                                     |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Capture traffic   | 60M events in 30 days, two events per request, 5 ms of Worker CPU per request                                                                                                                                                                          |
| Profile objects   | 83% of requests carry traits and make one object call of 10 ms. 3M calls a month find a value that differs, and each of those writes five rows, is confirmed by a second call and is copied to D1. 1M further calls read opt-out lists                 |
| Hourly fold       | 720 runs a month across all projects, scanning 5 GB of compressed data each. **This is a guess.** It grows with the identity tables                                                                                                                    |
| Hourly search     | 720 runs a month, each scanning 0.5 GB to find events stored twice. **Estimated** from the size of the columns it reads over eight days. A live trial scanned 0.04 GB for 12M events, but its short sequential IDs compress far better than real UUIDs |
| Streams           | 5,000 uncompressed bytes per event across **all** streams, including identity rows, envelope fields, escaping and replay                                                                                                                               |
| R2                | Twelve months accumulated at 35% of uncompressed volume, 1.2M Class A operations and four times that many Class B operations per month                                                                                                                 |
| Catalog           | 1.5M operations, compaction of the equivalent of one month of input bytes and 1.2M objects                                                                                                                                                             |
| Analytics queries | Zero by default, apart from the two hourly jobs. Add `scansGB` for compressed Basin SQL scans                                                                                                                                                          |

The trait inputs come from a sample of one real PostHog project, scaled to a month: about 50M ordinary events carried traits, and about 2.6M of them changed a stored value once page and device keys were ignored. The default share is those 50M over this model's 60M events, not a measured ratio. Measure your own. At 100 GB per fold run the SQL line alone reaches $180.

The model assumes the platform gets the account's included quotas. Shared account usage, a large number of individual event requests, bigger payloads, poor compression and a growing event history can move actual spend higher. The retention horizon is an input to the estimate. The deployment retains events until an Iceberg-aware process removes them. Snapshot expiration does not delete current records.

## Rate sources

Checked December 13, 2026. The model rounds excess request and object counts up to million-unit blocks. It uses the higher announced R2 Standard storage rate of $0.0185 per GB-month, even for accounts that still qualify for $0.015. Check new rates before budgeting.

- [Workers Paid](https://developers.cloudflare.com/workers/platform/pricing/) covers the plan, requests and CPU.
- [SQLite-backed Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/) covers RPC, duration, rows and storage. Deletes count.
- [Basin](https://developers.cloudflare.com/basin/platform/pricing/) covers SQL transforms, uncompressed Iceberg delivery, catalog operations, compaction and optional queries.
- [R2 Standard](https://developers.cloudflare.com/r2/pricing/) covers object operations and storage.

## Validate in a shadow deployment

Record account usage before the trial. Mirror a representative set of requests with stable UUIDs into a separate test project. Include peak hours and a normal weekday. Compare accepted totals to the Iceberg tables after the roll interval. Check identity changes, missed UUIDs, object calls and duration, data scanned per fold, Worker CPU, storage and billed SQLite rows. Subtract unrelated account usage, then extrapolate measured rates to 30 days and enter them into the calculator. Recheck monthly as retention and identity history accumulate.
