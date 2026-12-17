# Trial

Cost and latency figures in this repository are modeled unless they cite a trial run. This app deploys a disposable copy of the product, tries to break it, writes down what happened and deletes it again.

The stack in `alchemy.run.ts` uses the production declarations for the lake and both Workers. It adds a probe Worker, which measures from inside Cloudflare. Nothing is protected, and the bucket deletes its contents on destroy. Alchemy's state stays in this directory, so the trial adds no state Worker and touches no shared state store.

## Run it

Locally, in two terminals. This checks the harness and the code paths in about five minutes. It says nothing about Cloudflare's speed or prices: the stand-in for streams stalls for seconds when 20 requests arrive at once, and each replica read writes to disk.

```sh
pnpm --filter @waystone/trial trial init
pnpm --filter @waystone/trial local
pnpm --filter @waystone/trial trial run
```

On Cloudflare. This is billable.

```sh
pnpm --filter @waystone/trial trial plan --live       # Durations and cost. Contacts nobody.
pnpm --filter @waystone/trial trial up --live
pnpm --filter @waystone/trial trial run --live
pnpm --filter @waystone/trial trial run later --live --run <id>   # After an hour, and again after a day.
pnpm --filter @waystone/trial trial down --live
```

`ALCHEMY_PROFILE` chooses the account. It needs the Workers Paid plan and room for six more streams, sinks and pipelines. Cloudflare allows 20 of each per account. The login also needs permission to create account API tokens, because the stack makes two: one that writes the catalog and R2 storage, and one that reads SQL, catalog and storage. They go when the stack is destroyed, and expire four days after the last `up` if it never is. If your login cannot create tokens, put your own in `.local/trial.env` as `BASIN_CATALOG_TOKEN` and `BASIN_SQL_TOKEN`, and revoke them afterwards.

If a destroy leaves the bucket behind, use another stage for the next deployment, such as `TRIAL_STAGE=trial2`. The old bucket keeps its table definitions, and new sinks refuse to write to them.

Every command that can spend money needs `--live`. A run stops when its estimated use passes `--max-usd`, 10 by default. The estimate uses list prices and ignores allowances. It leaves out R2, catalog operations and object duration, which are small at these volumes.

## Strategy

Each phase answers a question that a local test cannot. They run in this order. If `smoke` fails nothing else runs.

| Phase      | Question                                                                                                | Fails when                                                                                                                                  |
| ---------- | ------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `smoke`    | Can flags reach ingestion? Do the tables exist before their first row?                                  | Any step of sign-in, targeting, bridging or the first commit does not work                                                                  |
| `commit`   | How soon can a report see an event?                                                                     | p95 is over 7 minutes, or a row is lost or doubled. Cloudflare promises exactly-once delivery                                               |
| `latency`  | What does an object cost a flag when it is awake, asleep for up to a day, new, or on another continent? | p95 is over 20 ms awake, 100 ms after up to 15 minutes, 150 ms after an hour or a day. A stored trait adds more than 30 ms to an evaluation |
| `queries`  | Does Basin SQL accept every statement?                                                                  | One is refused, or differs from SQLite on the same rows                                                                                     |
| `fold`     | Do many small runs, each waiting for the last, give the same people as one pass?                        | A fact is missed or decided twice, a device changes owner, or flags and reports disagree about a trait                                      |
| `faults`   | Do races, retries and cut connections lose or double anything?                                          | Reports count an event other than once                                                                                                      |
| `privacy`  | How long does an opt-out take?                                                                          | Capture accepts the person after 65 s, or a report ever shows what slipped through                                                          |
| `replicas` | How fast is a flag check on each continent, and how far behind is it? What if D1 is overloaded?         | p95 is over 100 ms in any region, a change or erasure takes over 1 s to show everywhere, or a burst loses someone's traits                  |
| `load`     | What happens at 20 to 170 times the expected average, and during a deployment?                          | Over 0.1% of steady requests are refused, or an accepted event is not stored                                                                |
| `scale`    | How do scans grow, and when does Basin SQL refuse?                                                      | A fold, report or erasure query is refused or wrong at up to 12 million events and 2 million people                                         |
| `repeats`  | What does listing repeated events save a report? What does the list cost?                               | The list is incomplete, changes an answer, or the deployed job does not reach the present within an hour                                    |
| `later`    | What changes after an hour, after a day and after compaction?                                           | As for `latency` and `scale`                                                                                                                |

`load` sends on a fixed schedule and does not wait for answers, so queueing shows up as latency. The 200 requests/s step uploads about 4 MB/s. Run it from a machine with that much bandwidth.

### What each result would change

| If                                                   | Then                                                                                                   |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Basin SQL refuses the `events` relation at some size | Filter by date first, and compare only events listed as repeated. Both are done. Daily tables are next |
| It refuses the fold's state query                    | Keep a compacted table of current identities, so the fold does not rank every version                  |
| One fold run scans much over 5 GB                    | The cost model is wrong. At 100 GB a run the bill roughly doubles. Same fix                            |
| Sleeping objects are slow                            | Evaluate with a deadline and a default, or send traits with the request                                |
| Distant objects are slow                             | Create objects near the application server, not near the person                                        |
| Rows are doubled or lost by a stream                 | Nothing for doubled events, since readers drop them. Lost rows would need a record of what was sent    |

### What it does not test

- A Cloudflare outage, or the bridge being down for hours. The local suites cover queueing and retries.
- A full month of data. `scale` stops at about a fifth of a month of events. A refusal beyond that is possible.
- Warehouse datasets. They use the same kind of stream as the six tables here.
- The invoice. Compare the account's billing page with the report after a day.

## Results

Each run writes `.local/runs/<mode>-<id>/results.jsonl` as it goes and a `report.md` at the end. Failures come first. Anything skipped is listed as not tested and never counts as a pass. Measurements without a limit are there to replace numbers in the [cost model](../../docs/cost.md).

Sizes are in `harness/sizes.ts`. Each phase uses its own project, and IDs carry the run's name, so several runs can share one stack.
