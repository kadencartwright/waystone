# Waystone

Waystone connects product analytics, a warehouse, feature flags and experiments on Cloudflare. In [Studio](docs/studio.md), teams can join product events to business data, build dashboards and serve versioned queries from their application. A team can build an audience from recent behavior, estimate the impact of a change, run a controlled release and send the result to a second person for approval. The application records a product event once. One event can satisfy several metric definitions across independent experiments.

**Migration status** · The local pilot includes a [versioned metric catalog](docs/studio.md#shared-metrics), [Iceberg publishing](docs/iceberg.md), [consent and operational account cleanup](docs/privacy.md), and a [Series Analytics adapter](docs/series-analytics.md). Keep the current provider serving existing workloads until the [migration checks](docs/acceptance.md) pass.

## Run locally

Use Node 24.11.1 or newer in the Node 24 series and npm. The integrated demo runs real Workers in Miniflare with local D1 and SQLite Durable Objects. An in-memory sink stands in for Basin. No accounts, API tokens or live traffic are needed.

```sh
npm ci
npm run demo
npm run dev
```

`npm run demo` runs the checks and exits. `npm run dev` runs the same scenario, prints a loopback URL and a temporary admin token, then keeps the console open. Use the **pilot** environment. Data is discarded on exit. Use synthetic data only.

1. **Studio → Dashboards** opens [two working examples](docs/examples.md). Inspect a Series Analytics listener count, change the series in **Queries** or follow the Year in Review funnel back to its source events.
2. **Audiences** shows eight listeners and their frozen pilot membership. Preview `share-v1`. A historical sample has a 50% link creation rate.
3. **Event catalog** shows the enabled view, successful link and failure rules. Look up `member-0` to see which variant the application rendered and which events got credit.
4. **Analytics** summarizes recent product captures separately from optional flag evaluation logs. An evaluation alone never enrolls someone.
5. **Experiments → View results** shows both arms and a failure guardrail. The demo advances the local enrollment clock by 25 hours to exercise maturity. Eight synthetic units are intentionally too few to recommend a rollout.
6. To try authoring, switch to a new empty environment and choose **Event catalog → Load sharing pilot**. This loads the [example design](apps/flags/examples/share.json) as an unpublished draft. Only `pilot` has a connected local ingestion project.

The [demo](scripts/demo.mjs) checks a repeated exposure, a simulated sink outage, continued flag evaluation and successful retries. It compares the D1 report with counts from the accepted facts and a separate replay of product events using validated rendered variants. The release exercise checks 48 events, 16 identity rows and 17 release and experiment records. Studio then adds synthetic listening and recap data and checks the dashboards, exposure counts, an outcome rule and a frozen audience.

## Instrument a feature

Build `@waystone/server` and `@waystone/browser` with `npm run build`. Install the local `apps/flags/build/sdk` package in the backend. Supply the origin of the flags Worker and an environment SDK key from the console. Verify account ownership and access in the application. Keep server credentials off the client. This example assumes the unmodified sharing pilot is published in staging.

```ts
import { createClient, renderedFlags } from "@waystone/server"

const waystone = createClient({
  origin: process.env.WAYSTONE_ORIGIN!,
  environment: "staging",
  key: process.env.WAYSTONE_KEY!,
})

const context = { id: "example-account", attributes: { plan: "member_plus" } }
const key = "episode-share-unlocks"
const result = await waystone.evaluate(context, { keys: [key] })

// After this specific decision reached the user, including an assigned control.
const view = await waystone.capture(context, {
  uuid: "share-view-52",
  event: "Share Access Option Viewed",
  properties: { enabled: true },
  rendered: renderedFlags(result, [key]),
})

// In the handler that creates the link. No experiment ID or flag read required.
const creation = await waystone.capture(context, {
  uuid: "share-created-52",
  event: "Episode Access Link Creation Resolved",
  properties: { outcome: "created" },
})
```

Use a fresh event ID for each new action and keep it stable on retries. A view enrolls a unit at most once. The pilot accepts a successful creation during the following 24 hours and waits 30 more minutes for late outcomes. Inspect `warnings`, `enrolled` and `credited` on each receipt. See the [measurement contract](docs/measurement.md) for the clock, permissions, deduplication and failure cases.

## How data moves

| Component | Responsibility |
| --- | --- |
| [Flags and console](apps/flags/README.md) | Effect Worker, Effect UI console and D1. Owns releases, typed decisions, trusted targeting context, enrollments, outcomes, reports and approval evidence. |
| [Shared protocol](packages/protocol/index.ts) | Both Workers validate the same product event shape and apply the same identity and property redaction rules. |
| [Ingestion](apps/ingest/README.md) | Effect Worker and a SQLite Durable Object per project. Reconciles identity links, deduplicates events and delivers product events and identity history to Basin. A separate authenticated stream takes release and experiment facts. |
| [Studio](docs/studio.md) | A Durable Object per environment manages recent SQLite data, versioned models, metric definitions and publication of larger Iceberg datasets. New SQL queries use Basin to read Iceberg. Saved queries serve dashboards and endpoints. |
| [Warehouse readers](apps/ingest/docs/bridge.md) | Three Iceberg tables on R2. SQL resolves current and historical identities, joins events to exposures, checks for conflicting retries and reads accepted outcomes. |

Each Alchemy deployment pair represents a tenant. An environment maps to the same stable project ID on ingestion. The Workers scale and deploy separately. The sealed experiment design and the D1 transaction determine official credit. A later identity merge can change an analytical grouping without moving the original experiment unit.

Send ordinary high-volume analytics directly to the [collector](apps/ingest/docs/capture.md). Send events that drive measurement, trusted traits or audiences through `capture` or `identify` on the product SDK. The D1 outbox forwards them automatically. Sending a second copy through a public route creates a different producer record.

## Guides

- [Studio and app queries](docs/studio.md), [choosing a chart](docs/chart-design.md), [source setup](docs/sources.md) and [migrating and comparing reports](docs/examples.md)
- [Dashboard parity with PostHog](docs/dashboard-parity.md) and [MCP reads and reviewed writes](docs/mcp.md) alongside [subscriptions and alerts](docs/dashboard-delivery.md)
- [Server, Effect, OpenFeature and browser SDKs](apps/flags/docs/sdks.md) and [.NET 8 server SDK](apps/flags/dotnet/README.md)
- [Audiences, consented sampling, baseline estimates and release previews](apps/flags/docs/audiences.md)
- [Decision rules and statistical assumptions](apps/flags/docs/statistics.md) and [evidence-backed rollout proposals](docs/proposals.md)
- [Observe an existing assignment provider and compare counts offline](docs/shadow.md)
- [Paired deployment and operations](docs/deploy.md) and [combined cost model](docs/cost.md)

## Verification

```sh
npm run check                 # Type checks, builds, tests and integrated replay
npx playwright install chromium
npm run verify                # Adds console, browser SDK, local Alchemy and .NET tests
npm run cost                  # Configurable workload estimate
```

Full verification needs Chromium and the .NET 8 SDK or a compatible SDK with .NET 8 targeting packs. Set `DOTNET_ROOT` if needed. The source workspaces retain the npm names `flagstone` and `waymark` for their individual scripts. They started from Flagstone `b770378` and Waymark `082166f`. All runtime sources, SQL, migrations and tooling live in this repository.

## Scope

Studio keeps 90 days of integrated events and facts locally. SQLite snapshots and models support 10,000 rows each. The optional [Iceberg path](docs/iceberg.md) handles paged exports, [incremental models](docs/iceberg.md#incremental-models) and interactive [Basin SQL](docs/iceberg.md#query-existing-iceberg-tables). Measure [warehouse counters](docs/counters.md) and [scan costs](docs/cost.md#measure-warehouse-scans) separately. Experiments default to sequential confidence bounds and can opt into Bayesian analysis for binary metrics. Existing studies retain their original assignment provider during comparison. Read the [acceptance criteria](docs/acceptance.md) before drawing conclusions about production parity or savings.
