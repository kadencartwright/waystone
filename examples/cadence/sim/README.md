# Can the next screen change before the report catches up?

A free listener taps an upgrade offer. The next prompt should change immediately, the episode should stay locked until payment, and the creator should eventually see one conversion. This local rehearsal checks each step, including lost responses, delayed publication and consent withdrawal.

## Run it

Use the linked Waystone workspace with Bun and its dependencies installed. Run from `examples/cadence`. You do not need a running app, Cloudflare account, service token or deployment.

| Command | Work it performs |
| --- | --- |
| `bun run sim` | Quick offline run with 120 SDK sessions, 12,000 captures, 20,000 independent flag reads and three headless UI journeys |
| `bun run sim --iceberg` | Adds a direct loopback handoff and real local Iceberg snapshots through 250,000 historical events |
| `bun run sim --full` | Runs the larger workload with a virtual clock, including an hour of creator reports and the delivery stress cases |
| `bun run sim --full --paced --iceberg` | Paces the 13-minute mixed workload against wall time and adds local warehouse checks through 12 million historical events |

For `--iceberg`, have `uv`, Python 3.12, PyIceberg 0.12.0 with the PyArrow and SQLite extras, PyArrow 26.0.1 and DataFusion 55.0.0 available in the local uv cache. Both Python invocations use `--offline`. The Alchemy provider binds a temporary loopback endpoint for the small handoff. The bulk warehouse runs in a temporary local directory. Allow several GB of free RAM and scratch space for a full warehouse run. Its 3 GiB query memory pool covers only part of the process.

Each run prints a unique `.local/sim/<run>/` directory. Open `report.html` directly. Read `results.json` for the measured distributions and capacity findings. Phase JSON files survive a later failure. `--iceberg` also records `queries.json` and `iceberg.json`. Pass `--keep` to retain both synthetic NDJSON streams for debugging, around 310 MiB for the full workload. Otherwise the runner removes them. Nothing here deploys resources or measures a bill.

A failed invariant exits nonzero. A completed run can still expose a capacity limit. Review `findings` for queue growth, overflow, missed arrival intervals and direct warehouse query failures before drawing conclusions.

Run `bun run test` in Cadence for the partial-publication, delayed withdrawal and funnel regressions. The first makes the stream silently omit one of three subscriptions, restarts the coordinator, and requires only the missing event to be resent. The package tests in `packages/alchemy-product` separately check migration parity and atomic rollback.

## Reference run on 26 December 2026

On `pure-alchemy` at `7554694` with these changes and Bun 1.4.5, all 100 UI journeys passed. The mixed workload reconciled 720,216 physical rows with 720,072 logical events, including 72 subscriptions. All 144 extra copies came from the injected retries. The separate offline stress case exceeded the 256-event buffer by four actions.

| Target captures/s | Scheduled duration | Late waves | SDK decision p95 | SDK decision p99 |
| ---: | ---: | ---: | ---: | ---: |
| 500 | 10 min | 1 / 15,000 | 4.41 ms | 6.62 ms |
| 1,000 | 1 min | 0 / 3,000 | 4.13 ms | 6.72 ms |
| 2,000 | 1 min | 127 / 6,000 | 4.25 ms | 20.55 ms |
| 4,000 | 1 min | 896 / 12,000 | 12.98 ms | 38.13 ms |

The generator shared the process with SQLite. Missed dispatches at the higher rates prevent a sustained throughput claim. The 0%, 25% and 100% matching controls produced 0, 13,702 and 55,002 operational row changes respectively.

At the end of the simulated hour the creator saw 298 of 360 subscriptions. All 360 appeared after delivery. At one subscription per second the default page left 329, 559 and 789 pending rows per stream at the three checkpoints. The 400-row experiment held at 329. At five per second both grew, reaching 4,749 and 4,149. The larger page still needed 60½ virtual minutes after arrivals stopped. Test multiple outstanding pages with a contiguous verified checkpoint before raising the production page size.

**Withdrawal during a signup burst.** With 1,000 grants ahead of a withdrawal, `app.recent()` immediately excluded the listener by checking the primary database. The scoped warehouse view alone kept returning the previously published event for 60 virtual minutes at 100 rows per page and 16 minutes at 400. The regression queries both sources a millisecond before the denial arrives, then verifies the view at publication. Any read that requires immediate suppression needs current consent information until delivery catches up.

The original funnel finished in 13.31 seconds with four million additional events in the paced run, then exhausted its 3 GiB query pool at that size in a separate accelerated repeat. It exhausted the pool in both runs with 12 million added. The largest repeatable success among the tested sizes was one million additional events. At 12 million, both audits verified 12,719,464 eligible events and 2,004,899 people. Each successful plan returned the exact expected 804,959 locked clicks → 604,969 opens → 200,061 activations, counted by person.

| Additional history | Original query after paced run | Original query after accelerated repeat | Trial query in repeat |
| ---: | ---: | ---: | ---: |
| 0 | 2.15 s | 2.26 s | 0.50 s |
| 250,000 | 2.68 s | 2.97 s | 0.62 s |
| 1,000,000 | 5.07 s | 4.82 s | 1.08 s |
| 4,000,000 | 13.31 s | Memory limit | 3.12 s |
| 12,000,000 | Memory limit | Memory limit | 8.91 s |

At the largest size, separately writing a temporary scoped copy and running the original funnel on it took 10.11 + 1.26 seconds in the paced run and 9.47 + 1.23 seconds in the repeat. The trial query avoided this extra copy. Query timings include local execution and collection in fresh query contexts. File caches can be warm. These samples establish feasibility, with too few observations for a stable latency estimate.

## What the full run measures

- **Listener behavior.** Run 100 separate headless Effect HTML journeys through Cadence's real client and app. Check the offer changes without a flag refetch and only a trusted subscription unlocks the episode. The UI timer covers the interaction, app requests and rendered view tree. Browser layout, paint and network latency are outside the measurement.
- **Mixed traffic.** Give 5,000 in-process SDK sessions distinct subjects. Grant consent, initialize decisions and clear setup work before measurement. Schedule 500 captures/s for ten minutes followed by 1,000, 2,000 and 4,000/s for one minute each. Every 100 actions include four episode completions and one offer interaction. The remaining 95 include page views, playback and the preceding click and modal open. Issue five independent flag reads per three captures. Activate a distinct paid listener every 10,000 actions. Simulate a lost response every 5,000 captures and check the exact UUID on retry.
- **Pacing.** Only `--paced` waits for the target mixed schedule. A wave is 20 individual captures plus the associated reads. Different listeners can run concurrently within a wave. The driver waits for completion before issuing the next wave and records lateness against the original schedule. `decisionMs` measures scheduled time to the qualifying SDK result. `lateWaves` counts starts delayed more than a full interval. Slow waves can bunch up. Rates are targets, and a late driver limits any capacity claim. Accelerated timings omit simulated waiting.
- **Expected results.** Check decisions against per-listener state. Match committed event rows in both directions against accepted requests by subject, event and UUID with multiplicity. Check logical counts, duplicate retries, change counts and final audience sizes. Reuse the captured rows for the warehouse audit. The workload order is deterministic. The SDK generates fresh IDs.
- **Operational load.** After setup, repeat 30,000 captures each at 0%, 25% and 100% audience matches. Count operational SQLite row changes separately from the lake. The ordinary control must perform zero operational writes. Consent reads, indexes, provider billing units and analytics storage are separate costs.
- **Reporting lag.** In an accelerated hour, send 24 browser events and 39 independent flag reads per second plus one subscription every ten seconds. Query the real scoped SQLite funnel each minute and again after draining. Compare each stage with the event delivery schedule. Separately verify that 24 idle hours of repair checks trigger no lake scans.
- **Delivery.** The local sink publishes after 300 virtual seconds. The coordinator verifies after 330 seconds. Queue 99, 100, 101, 1,000 and 5,000 grants. Then send distinct subscription receipts to one account at 0.1, 1 and 5/s for three verification cycles each. Record pending rows per stream and time to drain after traffic stops. Compare the default 100-row page with a simulator-only 400-row page. Browser telemetry goes directly to the stream. Subscription access takes effect independently of analytics verification.
- **Faults.** Check cross-session and tenant isolation, streak and offer expiry at 72 and 168 hours, a stale flag read, concurrent withdrawal during capture, invalid browser activation, 12 concurrent deliveries of one subscription, failed projection, restart after stream acceptance, recovery and the 256-event offline queue. Count overflow separately from the healthy traffic run.

## How the warehouse check works

The high-volume workload runs the actual SDK, mounted product routes, event and flag definitions, coordinator and shipped D1 migrations using local SQLite and simulated alarms. The small direct test sends four events through Alchemy's local Iceberg stream transport, verifies the decision precedes publication, then confirms that withdrawal excludes the rows from a scoped query. Raw historical files remain until the temporary warehouse is removed.

After the mixed workload, bulk-load its two reconciled streams into PyIceberg and use the snapshot's Parquet files in DataFusion. Repeat the generated Basin view and Cadence's 14-day funnel with 0, 250,000, 1 million, 4 million and 12 million additional historical events. The first four million historical events cover two million people. The rest are repeated heartbeats. Include a second tenant, denied listeners and linked devices. Verify exact distinct people, eligible events, offer interactions, activations and all three ordered funnel stages against independent expected counts.

If the direct funnel runs out of query memory, retain that failure. As a separate experiment, write the same scoped, deduplicated view to temporary Parquet and run the same funnel against it. Add the preparation and query times for a first read. This experiment installs no production cache. A long-lived copy would need to handle consent and identity changes before reuse.

The simulator also tests [a query specific to this three-step funnel](funnel.ts) in a fresh DataFusion context on the same files. It references the scoped view once. For each listener, it finds the first click, then checks whether the latest payment inside the 24-hour window follows the earliest valid open. The production compiler stays unchanged. The regression compares both queries separately for all 243 five-event histories on four different timelines, plus explicit date, order, identity and tie cases. The three-step shortcut does not cover segmentation, other step counts or arbitrary reporting windows.

## Where local evidence ends

The paced run, headless UI journeys and bulk history queries run in separate phases on one host. The hour checks reporting under traffic using SQLite. No test here establishes 5,000 concurrent browser connections, multi-region behavior, combined sustained production capacity, actual Cloudflare visibility delay, Worker limits or monthly cost. Resolve growing delivery queues and warehouse query limits locally before deciding whether to fund a small cloud canary.
