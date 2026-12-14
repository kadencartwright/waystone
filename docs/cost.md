# Combined monthly infrastructure estimate

Run from the repository root with Node 24. The inputs are traffic and storage assumptions for 30 days. Use `npm run cost -- --help` to list the overrides. Run `node --test scripts/cost.test.mjs` to check the arithmetic.

```sh
npm run cost
npm run cost -- events=60000000 integrated=60000000 requests=100000000 scansGB=1000
npm run cost -- integrated=3000000 retained=20000000 queueMinutes=240 audienceGB=1
```

The default scenario sends 3M of 60M events through the flags Worker. The remaining 57M go straight to ingestion. It assumes 100M remote flag requests, 1M new enrollments, 200k binary outcomes, 100 releases, 1,000 GB of compressed SQL scans and a year of accumulated lake storage. The modeled monthly cost is **$301.87** against $4,000 of analytics spend plus $1,960 of flag spend. Sending all 60M events through the flags Worker raises the estimate to **$1,084.55**, mostly from D1 writes. Use direct ingestion for events that do not need trusted attribution, audience updates or sampled previews.

The [calculator](../scripts/cost.mjs) reuses the [ingestion model](../apps/ingest/docs/cost.md) and [flag model](../apps/flags/docs/cost.md), including their dated rate assumptions. It counts the Workers plan, request allowance and CPU allowance once across both Workers. Durable Object SQLite and D1 have separate budgets. The flag comparison uses the marginal pricing from the flag model. Set `baselineUsd` to your analytics-only bill. Treat all totals as estimates and measure with representative traffic before budgeting.

## Studio costs

These totals exclude Studio’s additional D1 queue writes and reads, Durable Object calls, SQLite storage and queries, source pulls and scheduled model refreshes. Budget for each retained model version and the 90-day event and fact history. Include any additional Basin scans in `scansGB`. Measure these costs on an isolated deployment before comparing the complete system to your existing bill.

## What changes the estimate

- `events` includes `integrated`, which defaults to 5%. A capture costs one flags Worker call. Successful `exposures`, binary `outcomes` and `numeric` outcomes are projections of those calls. Each emits one additional fact. Counts can overlap when one event drives multiple metrics. The defaults cap exposures at half of integrated captures. Manual measurement traffic, client preflights and retries require separate budgeting.
- `eventsPerRequest` controls direct batching. The integrated route exports product rows and facts in separate HTTPS batches. The model assumes uniform arrivals into one integrated environment, one cron run per minute, up to 32 requests per lane per run, and at most `exportBatch` rows per request within 768 KiB. Only product rows reach the ingestion journal. `extraBytes` covers provenance per integrated event and `factBytes` covers each fact. The extra bytes affect stream delivery, compaction and retained storage. Adjust `objects` and `catalogOps` to reflect all three streams.
- Each accepted capture budgets eight D1 receipt writes across insertion and expiry, including three indexes. Each accepted exposure or outcome updates its receipt once more. Each queued product or fact row budgets six more across insertion, lease and deletion with one index. This queue is a D1 outbox. The marginal D1 charges apply included usage first to flag operations, then receipts and audiences, then the outbox. Even when a charge is zero, inspect the corresponding row counts. `queueMinutes` models pending storage. `receiptBytes` includes indexes for 72-hour receipts.
- Replace the assumed 8 ms of `captureCpuMs`, 50 ms of `cronCpuMs`, `readsPerEval`, `readsPerCapture`, `audienceWrites` per integrated event and total `audienceGB` with measured values. Include imports, rolling hits, preview samples, expiry and their indexes. Set `retained` and `retainedNumeric` to existing enrollment and numeric rows. The default starts with neither. `historyRate` is the sampled fraction of remote evaluations. `scansGB` includes dashboard and audience query scans.
- The estimate withholds the savings ratio when one D1 database exceeds 10 GB or scheduled processing falls behind under uniform traffic. A warning means the projected bill may omit growing backlog. The absence of a warning establishes no throughput guarantee. Monitor actual drain times, peak rates, queue age, project journal sizes and database growth.
