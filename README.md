# Waystone

Waystone connects product analytics, a warehouse, feature flags and experiments on Cloudflare. In [Studio](docs/studio.md), teams can join product events to business data, build dashboards and serve versioned queries from their application. A team can build an audience from recent behavior, estimate the impact of a change, run a controlled release and send the result to a second person for approval. The application records a product event once. One event can satisfy several metric definitions across independent experiments.

**Migration status** · The local pilot includes a [versioned metric catalog](docs/studio.md#shared-metrics), [Iceberg publishing](docs/iceberg.md), [consent and operational account cleanup](docs/privacy.md), and a [Series Analytics adapter](docs/series-analytics.md). Keep the current provider serving existing workloads until the [migration checks](docs/acceptance.md) pass.

## Trace the implementation

Open the [interactive architecture walkthrough](docs/architecture.html) locally to follow a listen through ingestion, experiments, Studio and the optional listener importer. Select any step for its source reference. Chapters 4–6 cover the four-feed assumption and the boundary between JSON imports and Parquet storage. The walkthrough documents revision `107017c` and works offline. The listener importer in chapters 4–5 has since been removed.

## Run locally

Install Node 24.11.1 or newer in the Node 24 series, pnpm 11.20.0, Bun and `uv`. This branch uses local Alchemy tarballs. Generate them before the first install and whenever the [manifest](vendor/alchemy/MANIFEST.json) changes.

Use a separate Alchemy checkout at the manifest’s `upstreamBase`. If you already have the patched, built checkout, skip the subshell. Run from Waystone’s root with `ALCHEMY_SOURCE` pointing to the checkout.

```sh
patch="$PWD/patches/alchemy-primitives.patch"
(
  set -e
  cd "$ALCHEMY_SOURCE"
  git submodule update --init --checkout -- submodules/distilled
  git apply "$patch"
  pnpm install --frozen-lockfile
  pnpm build:pkg
  pnpm ensure:built
)
node scripts/vendor-alchemy.mjs --source "$ALCHEMY_SOURCE"
```

Then run

```sh
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` builds the console and starts [one Alchemy stack](apps/flags/alchemy.dev.ts) for the flags Worker, D1, Durable Objects, R2 and [local Iceberg](docs/iceberg.md#run-iceberg-locally). Alchemy starts and stops the warehouse process. On first use, `uv` can download Python 3.12 and the pinned packages. The pilot needs no cloud account or deployment credentials. Use synthetic data only.

For an offline run after installing dependencies and warming the Python cache, use `UV_OFFLINE=1 pnpm dev`. pnpm checks for a matching install before running scripts. The [pinned Alchemy patch](patches/alchemy-primitives.patch) lets local development and the local Alchemy tests disable the CLI’s npm version check. The Workers use loopback services and local storage. To rebuild the console while editing, run `pnpm --filter @waystone/console build --watch` in a second terminal.

Open the **console** URL from Alchemy with the **pilot** environment selected. In a private editor, open `apps/flags/.local/secrets.env` and copy just the value of `FLAGSTONE_LOCAL_ADMIN` into the sign-in form. Keep the file out of commits, terminal logs and screenshots.

On a fresh pilot, the Alchemy `Seed` command [loads sample data](apps/flags/scripts/seed.ts) through the SDK and Worker APIs. Restarting keeps your edits. Alchemy state and local bindings live under `apps/flags/.alchemy`, and Iceberg data lives under `apps/flags/.local/iceberg`. Keep both directories and the keys together across restarts.

1. In **Studio → Queries**, select **Event counts · Iceberg** and choose **Run without cache** to read the events written by ingestion. If a batch is still queued, open **Event catalog → Lake delivery** and choose **Send ready rows**, then rerun the query after the commit.
2. In **Studio → Dashboards**, explore [Series Analytics and Year in Review](docs/examples.md). The example dashboards use Studio's recent event projection and imported listening data. In the recap funnel, eight people opened the recap, six started it and four finished.
3. In **Event catalog**, look up `member-0` to inspect a rendered variant and the events that received credit. **Audiences** shows the rolling `sharers` audience. **Experiments** shows the sharing experiment and its failure guardrail. The 24-hour observation window runs on the real clock.
4. To try authoring, switch to an empty environment and choose **Event catalog → Load sharing pilot** for an unpublished [draft](packages/core/examples/share.json). Only `pilot` has a connected local ingestion project and warehouse.

### Run the disposable checks

From the repository root, `pnpm demo` runs the [scripted replay](scripts/demo.mjs) and exits. It creates disposable Miniflare Workers with an in-memory sink, simulates delivery failures and advances enrollment timestamps to check mature results. It compares accepted facts with D1 and an independent event replay, then verifies the dashboards and a frozen audience. It discards its fixtures on exit and leaves the persistent pilot untouched.

## Instrument a feature

Run `pnpm build` from the repository root. Install `packages/server/dist` in your backend and, if needed, `packages/browser/dist` in your web app. The [SDK guide](apps/flags/docs/sdks.md) covers optional peers. Supply the origin of the flags Worker and an environment SDK key from the console. Verify account ownership and access in the application. Keep server credentials off the client. This example assumes the unmodified sharing pilot is published in staging.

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
| [Flags](apps/flags/README.md) | Effect Worker and D1. Owns releases, typed decisions, trusted targeting context, enrollments, outcomes, reports and approval evidence. |
| [Console](apps/console/src/main.ts) | The flags Worker serves the Effect UI application and a [separate viewer](apps/console/src/shared.ts) for shared dashboards. |
| [Shared protocol](packages/protocol/src/index.ts) | The SDK and Worker validate the same product event shape and apply the same identity and property redaction rules. |
| [Capture](packages/alchemy-product/README.md) | The flags Worker uses D1 for profile updates, identity claims and durable delivery. Demand-driven alarms publish events and changes to Basin. |
| [Studio](docs/studio.md) | A Durable Object per environment manages recent SQLite data, versioned models, metric definitions and publication of larger Iceberg datasets. New SQL queries use Basin to read Iceberg. Saved queries serve dashboards and endpoints. |
| [Warehouse readers](docs/iceberg.md) | Studio reads product.events_v1 and product.changes_v1. Enable product.datasets_v1 for additional datasets. |

The flags environment supplies both tenant and project IDs for product capture. The sealed experiment design and the D1 transaction determine official credit. A later identity merge can change an analytical grouping without moving the original experiment unit.

Send events through the product SDK with `capture` or `identify`. The D1 outbox forwards them automatically.

## Workspace layout

[The pnpm workspace](pnpm-workspace.yaml) groups applications under `apps/` and reusable code under `packages/`. [Turbo](turbo.json) coordinates builds, type checks and tests. Run root commands for the full project or select a package, for example `pnpm --filter @waystone/core test`.

- [Flags](apps/flags) serves the API and runs capture. [Console](apps/console) builds the static assets served by flags. [MCP](apps/mcp) runs as a separate local stdio process. [Trial](apps/trial) deploys a disposable copy to Cloudflare and tries to break it.
- [Alchemy Product](packages/alchemy-product/README.md) (`@waystone/alchemy-product`) packages the reusable capture, governance, flags, experiments, insights, warehouse, delivery, privacy, MCP, charts, and console primitives for standalone apps and future upstreaming.
- [Examples](examples/README.md) contains the flagship full-stack Effect UI reference app ([Cadence](examples/cadence/README.md)) plus four focused showcase apps (`saas-billing`, `checkout-experiment`, `creator-analytics`, and `zero-ops-edge`) built directly on `@waystone/alchemy-product`.
- [Core](packages/core/src) shares evaluation, measurement and Studio query logic across applications and SDKs. [Protocol](packages/protocol/src) defines the SDK and Worker data contracts and the [ingestion schema](packages/protocol/src/contract.ts). [Infra](packages/infra/src) contains shared Alchemy resources and state configuration.
- `pnpm build` writes the [server](packages/server) and [browser](packages/browser) SDKs to each package’s `dist/` directory. Build the [.NET SDK](packages/dotnet) separately with `pnpm --filter @waystone/dotnet pack:nuget`.

## Guides

- [Studio and app queries](docs/studio.md), [choosing a chart](docs/chart-design.md), [source setup](docs/sources.md) and [migrating and comparing reports](docs/examples.md)
- [Dashboard parity with PostHog](docs/dashboard-parity.md) and [MCP reads and reviewed writes](docs/mcp.md) alongside [subscriptions and alerts](docs/dashboard-delivery.md)
- [Server, Effect, OpenFeature and browser SDKs](apps/flags/docs/sdks.md) and [.NET 8 server SDK](packages/dotnet/README.md)
- [Audiences, consented sampling, baseline estimates and release previews](apps/flags/docs/audiences.md)
- [Decision rules and statistical assumptions](apps/flags/docs/statistics.md) and [evidence-backed rollout proposals](docs/proposals.md)
- [Observe an existing assignment provider and compare counts offline](docs/shadow.md)
- [Paired deployment and operations](docs/deploy.md) and [combined cost model](docs/cost.md)

## Verification

```sh
pnpm check                    # Type checks, builds, tests and integrated replay
pnpm --filter @waystone/flags exec playwright install chromium
pnpm verify                   # Adds console, browser SDK, local Alchemy and .NET tests
pnpm cost                     # Configurable workload estimate
```

Full verification needs Chromium and the .NET 8 SDK or a compatible SDK with .NET 8 targeting packs. Set `DOTNET_ROOT` if needed. The two Workers started from Flagstone `b770378` and Waymark `082166f`. All runtime sources, SQL, migrations and tooling live in this repository.

## Scope

Studio keeps 90 days of integrated events and facts locally. SQLite snapshots and models support 10,000 rows each. The optional [Iceberg path](docs/iceberg.md) handles paged exports, [incremental models](docs/iceberg.md#incremental-models) and interactive [Basin SQL](docs/iceberg.md#query-existing-iceberg-tables). Measure [warehouse counters](docs/counters.md) and [scan costs](docs/cost.md#measure-warehouse-scans) separately. Experiments default to sequential confidence bounds and can opt into Bayesian analysis for binary metrics. Existing studies retain their original assignment provider during comparison. Read the [acceptance criteria](docs/acceptance.md) before drawing conclusions about production parity or savings.
