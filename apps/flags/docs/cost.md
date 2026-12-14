# When does Flagstone meet the 10× cost target?

At **100 million billable remote requests per month**, the default model estimates **$41.88 for Cloudflare infrastructure and $1,960 for PostHog flags**. The ratio is 46.80×. Include [scheduled maintenance and optional features](#production-and-optional-features) when estimating your deployment. The target means the estimated Cloudflare bill is at most one tenth of the corresponding PostHog bill. At or below one million requests, PostHog is free and the modeled Cloudflare account costs $5. The default workload first reaches 10× at 1.5 million requests.

These are monthly USD estimates from public list prices checked on December 13, 2026. They assume one dedicated Workers Paid account, one D1 database, application logs disabled and the full monthly allowances available. Your bill depends on actual traffic, CPU, cache behavior, retained data and other workloads. The comparison excludes analytics products, negotiated rates, taxes, CI and Alchemy deployment state, customer-side compute, engineering, monitoring and on-call support. PostHog operates a managed service. Running Flagstone makes your team responsible for operating it.

## Reproduce the estimates

```sh
pnpm --filter @waystone/flags run cost
pnpm --filter @waystone/flags run cost --help
pnpm --silent --filter @waystone/flags run cost --requests 100000000 --json
```

The [calculator](../scripts/cost.ts) compares the same number of billable **remote calls**. Each can evaluate any number of flags. `--json` shows inputs, usage and each charge before rounding. [Tests](../test/cost.test.ts) cover tier boundaries, the published Workers example, storage limits and the CLI.

| Monthly remote calls | PostHog | Cloudflare | PostHog ÷ Cloudflare | Modeled storage |
| ---: | ---: | ---: | ---: | ---: |
| 0 | $0 | $5.00 | — | 0.250 GB |
| 1M | $0 | $5.00 | — | 0.253 GB |
| 2M | $100 | $5.00 | 20.00× | 0.255 GB |
| 10M | $460 | $5.45 | 84.37× | 0.276 GB |
| 50M | $1,460 | $21.64 | 67.46× | 0.378 GB |
| 100M | $1,960 | $41.88 | 46.80× | 0.506 GB |
| 1B | $10,960 | $406.20 | 26.98× | 2.810 GB |

The table is a billing calculation. No throughput or CPU measurements from a deployed Worker are assumed. In particular, the 1B row does not establish that one D1 database will sustain that traffic.

## Price schedules

[PostHog's flags and experiments rate card](https://posthog.com/docs/billing/what-you-pay-for-per-feature-flag) applies marginal monthly rates. The first million requests are free. The next 1M cost $100 per million, the next 8M cost $45 per million, the next 40M cost $25 per million and the remainder cost $10 per million. Experiments share these tiers. Exclude empty or otherwise nonbillable `/flags` calls and `$feature_flag_called` events from the baseline. If the equivalent integration also makes extra Worker calls, include them in the traffic budget.

[Cloudflare Workers Standard](https://developers.cloudflare.com/workers/platform/pricing/) costs $5 per month including 10M requests and 30M CPU milliseconds. Additional requests cost $0.30 per million and additional CPU costs $0.02 per million milliseconds. Static assets served directly incur no request cost. [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) includes 25B reads, 50M writes and 5 GB of storage per month. The respective overages are $0.001 per million rows, $1 per million rows and $0.75 per GB-month. All three row and storage allowances are account-wide.

## Workload assumptions

All overrides below are monthly counts except where units are indicated. Each dynamic call incurs one Worker request. D1 row estimates follow the [API routing](../src/worker/index.ts), [experiment queries](../src/worker/experiments.ts) and [release schema](../migrations/0001_initial.sql).

| Option | Default | Effect |
| --- | ---: | --- |
| `--requests` | table above | Billable remote evaluations. A cache miss reads the current release. |
| `--cache-hit` | 0 | Fraction from isolate memory, between 0 and 1. Hits still consume Worker requests and CPU. |
| `--cpu-ms` | 5 | Assumed mean billed CPU milliseconds across **all** dynamic requests. Replace with measured CPU, excluding idle time. |
| `--exposures` | 1% of remote calls | Each reads the current config, checks its version during insertion and writes one new enrollment. |
| `--events` | 20% of exposures | Binary conversions. Each reads the design and enrollment and updates one row. Several outcomes can share an enrollment. |
| `--admin` | 10,000 | Allow 100 row reads and one write per call on average for release management, console requests and other overhead. |
| `--reports` | 120 | Each reads one design and budgets two reads per retained and new enrollment for grouping. |
| `--retained` | 0 | Enrollment rows at the start of the month, across all environments. |
| `--unit-bytes` | 256 | Storage per enrollment including its key and SQLite overhead. |
| `--config-gb` | 0.25 | End-of-month GB for releases, designs and other database overhead. |
| `--snapshots`, `--unchanged` | 0 each | Full definition downloads and conditional 304 responses respectively. Both require one Worker call and one D1 read. |

The model counts every exposure as new and every event as a successful update. Deduplication can lower actual writes. It charges the end-of-month footprint for the entire month and assumes every report scans that enrollment population. A report actually focuses on one experiment. In a local Miniflare check, grouping 10,001 enrollment rows reported 20,002 reads. Adding 10,000 units with 64-character hashed identifiers and short keys grew SQLite by about 120 bytes per row. Real identifiers, page utilization and query plans vary. Check D1 `rows_read`, `rows_written` and `size_after` on representative traffic.

Under the 100M default scenario, 1M exposures, 200,000 events, 10,000 admin calls and 120 reports bring Worker volume to 101,210,120 calls and 506,050,600 CPU milliseconds. Request overage is $27.363036 and CPU overage is $9.521012. Add the $5 subscription. D1 stays within allowance at 343,400,120 row reads, 1,210,000 writes and 0.506 GB.

## Production and optional features

The baseline above isolates serving and binary experiments. The [Alchemy production stack](../alchemy.run.ts) also schedules a Worker **every minute** for history expiry and webhook delivery. Include `--cron-runs 43200` for 30 days, even with history disabled. Scheduled runs alone raise the 100M example to **$41.90**. The calculator keeps optional traffic at zero by default so earlier estimates remain reproducible. Set `--cpu-ms` to the observed average across all dynamic routes and scheduled invocations, including encryption, analytics and webhook processing.

An example with 100M remote requests includes 20M browser evaluations, 1M additional numeric events, 1% sampled history, 120 analytics views and the production schedule.

```sh
pnpm --silent --filter @waystone/flags run cost --requests 100000000 --numeric-events 1000000 \
  --browser-requests 20000000 --browser-sessions 1000000 --browser-preflights 1000000 \
  --sample-rate 0.01 --retention-days 7 --history-reports 120 --cron-runs 43200 --json
```

At 5 ms average CPU, this scenario estimates **$43.10** for Cloudflare, **45.47×** below the same PostHog flag bill. It budgets 104,253,440 Worker requests, 10,210,000 D1 row writes and about 1.065 GB of storage. It excludes the cost of your application's own authenticated endpoint for requesting browser tokens. Increase the sample to 100% and seven days of history alone would use around 23.89 GB. The calculator withholds a savings claim above D1 capacity. Real report performance can become a constraint earlier.

| Additional option | Default | How to count it |
| --- | ---: | --- |
| `--numeric-events` | 0 | Additional [numeric measurements](statistics.md#choose-a-metric) such as individual purchases. Each costs a Worker call, design and enrollment reads, and an event row. |
| `--retained-numeric`, `--numeric-bytes` | 0 and 320 | Existing numeric event rows and estimated bytes per event, including the composite key. |
| `--browser-requests` | 0 | The browser subset of `--requests`, including polls. D1 always serves the current config on this path. |
| `--browser-sessions`, `--browser-preflights` | 0 each | Additional session token calls including renewals and actual browser OPTIONS requests. These add Worker invocations without database lookups. |
| `--browser-measurements` | 0 | Browser subset of exposures, binary events and numeric events. Each requires an extra D1 configuration read to verify its scope. |
| `--sample-rate` | 0 | Expected fraction of remote evaluations recorded. Set 0.01 for a 1% sample, corresponding to `analytics.sampleRate: 100` in basis points. |
| `--retention-days`, `--history-bytes` | 7 and 1,024 | Active lifetime from 1 to 90 days and estimated bytes per sampled call with indexes. Increase bytes for large decision sets. |
| `--history-reports`, `--history-flags` | 0 and 4 | Analytics requests including refreshes, and estimated decisions in each sampled response. The decision count controls read estimates. Set storage bytes separately. |
| `--cron-runs` | 0 | Budget one Worker invocation and two D1 index probes per run, plus the work below. Use 43,200 for a 30-day production month. |
| `--webhook-attempts` | 0 | Delivery attempts, including retries. Budget six reads and six writes per attempt for lookup, lease, final status and index changes. Include queue creation and retained delivery records in admin and config budgets. |

### Estimating D1 usage

- **Numeric reports.** For a mixed workload, assume every report groups three reads per enrollment plus one per retained or new [numeric event](../migrations/0002_numeric_events.sql). Local Miniflare tests with 10,000 enrollments and about 20,000 numeric events reported 50,000 row reads. Adding 10,000 events grew the database by about 195 bytes per event. Only accepted observations consume event storage.
- **History.** [Sampling](../src/worker/analytics.ts) is by subject, so high-volume users can skew the fraction of recorded calls. Assume constant traffic in a 30-day month and existing history at steady state. Active rows equal sampled calls times retention days divided by 30, rounded up. Each [scheduled run](../src/worker/index.ts) deletes up to 5,000 expired records. If capacity falls short, the model adds this month's undeleted rows to storage. Inspect `features.backlog` in the JSON output. Carry any prior backlog, unused database pages and other retained records in `--config-gb`.
- **History writes.** Each new record occupies one table row and [three indexes](../migrations/0004_delivery.sql). The budget allows four writes per insert and four reads plus four writes per expiry, including index work. On local Miniflare, summaries of four short decisions took about 599 bytes per call. A 5,000-record deletion reported 20,000 reads and 5,000 writes. The write budget deliberately leaves room for [index charges](https://developers.cloudflare.com/d1/platform/pricing/). Verify against production metadata.
- **History reads.** Each analytics report runs four queries. The budget allows `4 + 6 × history-flags` reads per retained record for scanning and grouping decisions. Actual queries can cover a smaller time range or user cohort. Check representative response times before enabling automatic dashboard refreshes.
- **Webhooks.** The [delivery loop](../src/worker/hooks.ts) accepts up to 12 jobs per scheduled run. The model counts outgoing fetches as [Worker subrequests](https://developers.cloudflare.com/workers/platform/pricing/), with CPU included in the scheduled invocation. A receiving endpoint may incur its own charges.

## Sensitivity and limits

| Change at 100M remote calls | Cloudflare | Ratio |
| --- | ---: | ---: |
| `--cpu-ms 20` | $72.25 | 27.13× |
| `--cpu-ms 100` | $234.18 | 8.37× |
| `--exposures 25000000 --events 30000000 --reports 1200` | $104.86 | 18.69× |
| `--retained 39000000` | Exceeds 10 GB | — |

The [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) include a hard 10 GB maximum per paid database and a 30-second query limit. The calculator uses decimal GB and withholds the ratio above the modeled storage ceiling. Enrollment and release history accumulate. Revisit `--retained` and `--config-gb` monthly. At 256 bytes per enrollment and 0.25 GB of other data, about 38 million retained units would fill this database. Plan archival or partitioning before reaching that point. Neither is automated here.

Single-database queries serialize. At 1B remote calls over 30 days, the average rate is already about 386 evaluations per second before experiment traffic. Bursts and long report queries can overload D1 well before storage fills. Load-test representative peaks, query times, actual cache hits and CPU before relying on these figures. Account-wide overages or enabling additional logging can change the result.

## Local evaluation

With [PostHog local evaluation billing](https://posthog.com/docs/billing/what-you-pay-for-per-feature-flag), each full definition download consumes 10 request units and a supported unchanged ETag refresh consumes one. In-memory decisions are free on both sides. Count actual fallback remote calls in `--requests` and pass explicit exposure and event totals for local decisions. For example, the following workload uses 990,000 PostHog units and keeps PostHog free, while Cloudflare costs $5.

```sh
pnpm --filter @waystone/flags run cost --requests 0 --snapshots 1000 --unchanged 980000 --exposures 20000 --events 4000
```
