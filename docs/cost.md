# Combined monthly infrastructure estimate

Run from the repository root with Node 24. The inputs are traffic and storage assumptions for 30 days. Use `pnpm run cost --help` to list the overrides. Run `node --test scripts/cost.test.mjs` to check the arithmetic.

```sh
pnpm cost
pnpm run cost events=60000000 integrated=60000000 requests=100000000 scansGB=1000
pnpm run cost integrated=3000000 retained=20000000 queueMinutes=240 audienceGB=1
```

The default scenario sends 3M of 60M events through the flags Worker. The remaining 57M go straight to ingestion. It assumes 100M remote flag requests, 1M new enrollments, 200k binary outcomes, 100 releases, 1,000 GB of compressed SQL scans and a year of accumulated lake storage. The modeled monthly cost is **$145.82** against $4,000 of analytics spend plus $1,960 of flag spend. Sending all 60M events through the flags Worker raises the estimate to **$987.47**, mostly from D1 writes. Use direct ingestion for events that do not need trusted attribution, audience updates or sampled previews.

The [calculator](../scripts/cost.mjs) reuses the [ingestion model](../apps/ingest/docs/cost.md) and [flag model](../apps/flags/docs/cost.md), including their dated rate assumptions. It counts the Workers plan, request allowance and CPU allowance once across both Workers. Durable Object SQLite and D1 have separate budgets. `traitD1` is the copy of everyone's traits that flag checks read. `traitReads` is the share of flag requests that read a stored trait from D1, 100% by default, which adds $0.10 here. The hourly identity fold is part of `sqlScans`. Its scan volume is a guess: at `foldScanGB=100` the total becomes $315.92. The flag comparison uses the marginal pricing from the flag model. Set `baselineUsd` to your analytics-only bill. Treat all totals as estimates and measure with representative traffic before budgeting.

## Studio costs

These totals exclude Studio’s additional D1 queue writes and reads, Durable Object calls, SQLite storage and queries, source pulls and scheduled model refreshes. Budget for each retained model version and the 90-day event and fact history. Include any additional Basin scans in `scansGB`. Measure these costs on an isolated deployment before comparing the complete system to your existing bill.

[Transactional counters](counters.md) replace per-batch recounts with logical row changes and a weekly audit. The benchmark records extra index writes as well as reads. For [incremental models](iceberg.md#incremental-models), include verification queries, replacement snapshots and retries.

## Measure warehouse scans

Set `"logUsage": true` next to `warehouse` in an isolated lake registry. Capture the flags Worker's unsampled console output during a representative billing month. Application logging is enabled by default with invocation logs disabled. Include log ingestion and retention in your budget. Setting `WAYSTONE_OBSERVABILITY=false` in Alchemy disables persistent logs. Use an approved log collector and extract one JSON object per successful `basin_query` event, without the log envelope. The lake client emits numeric [Basin metrics](https://github.com/cloudflare/workers-sdk/blob/main/packages/wrangler/src/basin/sql.ts) only. Missing counters are null. This instrument covers the Studio Iceberg client, so budget other clients separately.

```sh
node scripts/basin-scans.mjs /tmp/waystone-scans.jsonl 0
```

The last argument is the remaining shared allowance in GB, defaulting to zero. The [calculator](../scripts/basin-scans.mjs) applies [Basin's data-query rates](https://developers.cloudflare.com/basin-sql/platform/pricing/) of $0.0025 per GB with a 10 MB minimum per query before subtracting any remaining part of the 10 GB monthly allowance. It rejects missing scan counts. It cannot detect omitted events or reconcile billing. Check completeness against account usage. Use the metered GB in the main estimate once, without applying the allowance twice. Track retries, failed or truncated reads and any missing responses separately. Measure the baseline, ordinary deltas, recovery, compaction and interactive reads. A synthetic 50 TB of metered scans costs $125 before any allowance. This covers only SQL scans.

## What changes the estimate

- `events` includes `integrated`, which defaults to 5%. A capture costs one flags Worker call. Successful `exposures`, binary `outcomes` and `numeric` outcomes are projections of those calls. Each emits one additional fact. Counts can overlap when one event drives multiple metrics. The defaults cap exposures at half of integrated captures. Manual measurement traffic, client preflights and retries require separate budgeting.
- `eventsPerRequest` controls direct batching. The integrated route exports product rows and facts in separate HTTPS batches. The model assumes uniform arrivals into one integrated environment, one cron run per minute, up to 32 requests per lane per run, and at most `exportBatch` rows per request within 768 KiB. `extraBytes` covers provenance per integrated event and `factBytes` covers each fact. The extra bytes affect stream delivery, compaction and retained storage. Adjust `objects` and `catalogOps` to reflect all five streams.
- Each accepted capture budgets eight D1 receipt writes across insertion and expiry, including three indexes. Each accepted exposure or outcome updates its receipt once more. Each queued product or fact row budgets six more across insertion, lease and deletion with one index. This queue is a D1 outbox. A flags-only deployment has a [limited standalone buffer](deploy.md#acceptance-and-recovery) instead. Budget for its two partial indexes, byte accounting and expiry writes separately. The marginal D1 charges apply included usage first to flag operations, then receipts and audiences, then the outbox. Even when a charge is zero, inspect the corresponding row counts. `queueMinutes` models pending storage. `receiptBytes` includes indexes for 72-hour receipts.
- Replace the assumed 8 ms of `captureCpuMs`, 50 ms of `cronCpuMs`, `readsPerEval`, `readsPerCapture`, `audienceWrites` per integrated event and total `audienceGB` with measured values. Include imports, rolling hits, preview samples, expiry and their indexes. Set `retained` and `retainedNumeric` to existing enrollment and numeric rows. The default starts with neither. `historyRate` is the sampled fraction of remote evaluations. `scansGB` includes dashboard and audience query scans.
- The estimate withholds the savings ratio when one D1 database exceeds 10 GB or scheduled processing falls behind under uniform traffic. A warning means the projected bill may omit growing backlog. The absence of a warning establishes no throughput guarantee. Monitor actual drain times, peak rates, queue age, data scanned per fold and database growth.

## Test the three 10× targets against measured bills

The [acceptance command](../scripts/cost-acceptance.mjs) compares paid analytics, paid flags and the whole platform independently. It uses no price assumptions or default traffic. **All three results remain unverified until measured ledgers are supplied.** The fixtures in the tests are synthetic.

Generate an empty template outside the checkout, fill it from the same reconciled billing period on both providers and run the comparison.

```sh
node scripts/cost-acceptance.mjs --template > /tmp/waystone-evidence.json
node scripts/cost-acceptance.mjs /tmp/waystone-evidence.json
```

- Use UTC `start` and `endExclusive` dates and the same project set in `scope`. Reference the source usage exports and scoped invoices with opaque labels in `usageRef` and `invoiceRef`. Keep raw bills, credentials and personal data outside the repository.
- Count the same logical events, flag requests, synchronized warehouse rows, query runs, insight runs and experiment exposures on both systems. Count retries in spend only. Use the same retention horizon in days. All seven measurements must be positive and equal across the two ledgers. This full-platform check requires a workload exercising every product.
- Use integer USD cents after applicable credits and discounts, excluding unrelated services and taxes consistently. Reconcile the allocations to the account's scoped `totalCents`. Each row needs a unique charge `id` and a reference in `evidence`. Supply a row with explicit zero cents and supporting evidence for activity included in another paid service. Never duplicate an invoice charge. Split it into reconciled subitems when necessary.
- Allocate PostHog charges to `analytics`, `flags` and `studio`. Place the warehouse, query and insight workload in Studio. On Waystone, `capture` covers analytics ingestion and identity, `evaluation` covers flags and experiment measurement, and `warehouse`, `refreshes`, `queries` and `insights` belong to Studio. Include all source synchronization, transforms, SQL scans, cache and dashboard traffic. Attribute shared `platform`, `retention` and `recovery` charges across the three products once. Include Workers, D1, Durable Objects, R2, Basin, retained revisions, retries, backfills and the recovery exercise wherever incurred. Document the cost drivers and division of shared allowances in `checks.allocationRef`.
- Record evidence of matching reports, reconciled counts, timing and drained queues under `reconciliationRef`. Use `recoveryRef` for a successful failure and recovery exercise under load. Set `reconciled` and `recovered` to true only after the checks succeed. The command checks the figures and attestations. It cannot authenticate an invoice or inspect the referenced records.

Each budget is one tenth of equivalent PostHog spend rounded down to whole cents. The combined figure sums all three product allocations, including Studio, exactly once. A zero PostHog product baseline cannot pass that product's target. If Waystone incurred zero allocated cents the ratio is null and the budget comparison still applies. Exit status 0 requires all three targets to pass, 2 signals at least one missed target and 1 signals incomplete or invalid evidence.
