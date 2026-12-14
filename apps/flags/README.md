# Waystone flags and console

Self-host feature flags and controlled experiments on Cloudflare. A single Worker runs the Effect API and serves the Effect UI console and shared dashboards through Workers Static Assets. D1 stores releases, approvals, immutable experiment designs, deduplicated outcomes and optional evaluation history. Alchemy v2 provisions the stack, migrations, secret bindings and Cloudflare-hosted deployment state. Product events and release records are forwarded through a D1 outbox to the [ingestion Worker](../ingest/README.md). Start with the [local pilot](../../README.md#run-locally) and [paired deployment guide](../../docs/deploy.md).

## Guides

| Workflow | Where to start |
| --- | --- |
| Map events to exposures and outcomes | [Measurement contract](../../docs/measurement.md) |
| Explore funnels, transitions and journeys | [Choosing a chart in Studio](../../docs/chart-design.md) |
| Target a behavioral audience and estimate impact | [Audiences and previews](docs/audiences.md) |
| Propose a rollout from experiment results | [Guarded reviews](../../docs/proposals.md) |
| Use one assignment for several typed values | [Multivariate flags and DevCycle comparison](docs/devcycle.md) and [schema validation](docs/schemas.md) |
| Evaluate flags from Effect or TypeScript | [Effect service, Layer, typed errors and OpenFeature](docs/sdks.md) |
| Use C# from a trusted backend | [.NET 8+ server SDK](../../packages/dotnet/README.md) |
| Deliver public-safe decisions to a web app | [Browser SDK and OpenFeature](docs/delivery.md) |
| Test revenue, bounded numeric values or conversions | [Metrics, event IDs, inference and guardrails](docs/statistics.md) |
| Delegate releases to a team | [Roles, approvals and audit log](docs/governance.md) |
| Investigate past decisions and send release notifications | [Evaluation history and webhooks](docs/delivery.md#evaluation-history) |
| Manage the environment configuration as code | [Alchemy release resource](docs/alchemy.md) |

## Run locally

Install Node 24.11.1 or later in the Node 24 series, pnpm 11.20.0 and `uv`. From the repository root, run

```sh
pnpm install --frozen-lockfile
pnpm dev
```

The root command builds the [console](../console) and starts one [Alchemy stack](alchemy.dev.ts) for both Workers, their storage and the [Iceberg service](../../docs/iceberg.md#run-iceberg-locally). The first start can download Python 3.12 and dependencies through `uv`. After editing the console, run `pnpm --filter @waystone/console build` from the root to refresh its assets.

The [console](../console/src/main.ts) and [shared dashboards](../console/src/shared.ts) use native [Effect UI](https://ui.effect.website/) components. Each component defines its model, messages and update function. In the [release workflow](../console/src/releases.ts), History loads revisions with queries and Review submits changes with a command. Both report events to their parent. The [interaction tests](../console/test/release-console.test.ts) exercise validation and retries.

Open Alchemy's **console** URL and select **pilot**. Open `apps/flags/.local/secrets.env` privately and paste the value of `FLAGSTONE_LOCAL_ADMIN` into the sign-in form. Keep the ignored file private and preserve it alongside `apps/flags/.alchemy` and `apps/flags/.local/iceberg`. The keys and local data survive a restart.

On a fresh pilot, [the seed](scripts/seed.ts) publishes a sharing experiment, records evaluations and events, flushes exports and saves two dashboards and an Iceberg query. Follow the [pilot walkthrough](../../README.md#run-locally) to inspect them. Use synthetic data only.

To explore flags independently, switch to an empty local environment and choose **Load sample as draft**. Inspect the checkout offer in **Variables** and run the sample context in **Simulator**. **Compare release impact** compares the draft against the current release in the browser. **Review & publish** creates a revision. **History** can restore an older revision as a draft. Only `pilot` is connected to local ingestion and Iceberg.

For a disposable replay that exercises outages and advances the experiment clock, run [`pnpm demo` from the repository root](../../README.md#run-the-disposable-checks).

## Standalone serving cost

Use the [combined model](../../docs/cost.md) to include ingestion, shared allowances, product receipts and export queues.

At **100 million billable remote requests per month**, the [reproducible pricing model](docs/cost.md) estimates **$41.90/month** for serving on Cloudflare with scheduled maintenance versus **$1,960/month** at [PostHog list pricing](https://posthog.com/docs/billing/what-you-pay-for-per-feature-flag). That is **46.8×** at 5 ms average CPU, 1M exposures, 200K events, 120 reports, 43,200 scheduled invocations and no prior enrollments. A call that returns 50 flags counts once. Estimates include the Workers Paid subscription and assume the account's monthly allowances are available.

```sh
pnpm --filter @waystone/flags run cost
pnpm --filter @waystone/flags run cost --requests 100000000 --exposures 1000000 --events 200000 --cpu-ms 5 --cron-runs 43200 --json
pnpm --filter @waystone/flags run bench
```

**The target depends on the workload.** PostHog's first million requests are free. In-memory evaluation can also make a PostHog deployment inexpensive. At 100 ms average CPU the same 100M workload misses the 10× target. The calculator excludes staff, operations, negotiated rates and deployment tooling. The benchmark compares SDK and Worker decisions on local workerd and times the warm path. Use production Worker CPU, D1 usage and retained data to calibrate the model.

The [expanded workload](docs/cost.md) adds browser authorization and preflight requests, numeric events, maintenance and seven days of 1% sampled history. Its estimate is $43.10/month under the same 5 ms CPU assumption. Full sampling at this volume exceeds the capacity of one D1 database. Use **Analytics** to configure sampling and retention. History starts off.

## What to try

- **Keep related values together.** Configure up to 32 named variants with up to 64 typed variables each. Set different traffic splits for different audiences, then read all assigned values from one SDK evaluation. Download the TypeScript definitions from **Variables**. [Try the checkout example](docs/devcycle.md#try-a-checkout-offer).
- **Target across entities.** Combine nested Boolean expressions over users and multiple named groups, reusable segments and flag prerequisites. Match IPv4/IPv6 networks, arrays and strict semantic versions. Apply scheduled ramps with separate enrollment and variant hashes. The [targeting guide](docs/targeting.md) includes a complete example.
- **Keep tests independent.** Split traffic between disjoint layer ranges, reserve gaps for holdouts and randomize by user or group. Each experiment ID freezes its allocation, metric definitions and transitive targeting dependencies. You can pause and resume the same design.
- **Look at a test while it runs.** For binary conversions and bounded numeric outcomes the [statistics engine](docs/statistics.md) uses anytime-valid confidence sequences with simultaneous coverage across arms and metrics. Recommendations incorporate a minimum practical effect, guardrail tolerances, mature sample sizes and a sample ratio check. No recommendation changes a flag automatically.
- **Know the scope.** Compared with [PostHog's frequentist engine](https://posthog.com/docs/experiments/statistics-frequentist), Flagstone focuses on repeated monitoring and explicit decision rules. It supports per-unit sums and averages including revenue. Use [rolling or frozen behavioral audiences](docs/audiences.md) for targeted delivery. Use [Studio](../../docs/studio.md) for trends, funnels, retention, saved SQL and shared dashboards. The console has no session replay or dedicated percentile builder.

## Integrate a backend

Use **SDK key** as an owner or admin to get the environment-specific credential. Keep it on trusted servers. Run `pnpm --filter @waystone/server build` at the repository root, then install the local SDK package in your application.

```sh
pnpm add /path/to/waystone/packages/server/dist effect@^4.2.1
```

Use the Effect service to evaluate the published sample and record an exposure when delivering a search layout.

```ts
import { Effect, Redacted } from "effect"
import { Flagstone, variablesFor } from "@waystone/server/effect"

const layer = Flagstone.layer({
  origin: "https://your-worker.workers.dev",
  environment: "production",
  key: Redacted.make(process.env.FLAGSTONE_KEY!),
})

const renderSearch = Effect.gen(function* () {
  const flags = yield* Flagstone
  const context = { id: "user-981", attributes: { country: "CA" } }
  const result = yield* flags.evaluate(context, { keys: ["search-layout", "checkout-offer"] })
  const label = variablesFor(result).variableValue("checkout-label", "Subscribe")
  const layout = result.decisions["search-layout"]
  if (layout?.experiment) yield* flags.expose("search-layout", context, layout)
  return { label, layout }
})

const page = await Effect.runPromise(renderSearch.pipe(Effect.provide(layer)))
```

Keep the original unit and experiment ID on the server to track a later outcome. The [SDK guide](docs/sdks.md) also covers the Promise client, periodic refresh and typed failures. For local Effect evaluation, call `yield* flags.refresh()` and then `yield* flags.local(context)` as often as needed. Refresh again before the default 30-second age limit. The [API guide](docs/api.md) covers freshness, fallback handling, attribution and authorization. A [runnable example](examples/demo.ts) exercises local decisions and measurement.

## Deploy to Cloudflare

For the integrated application, use the [paired deployment guide](../../docs/deploy.md). The following commands from the repository root start a flags-only deployment. The first two commands are for a new installation. Existing installations must supply their existing secrets and use the original Alchemy profile and stage.

```sh
pnpm --filter @waystone/flags run secrets
pnpm --filter @waystone/flags exec alchemy profile edit --profile default --add Cloudflare
pnpm --filter @waystone/flags run plan --stage prod
pnpm --filter @waystone/flags run deploy --stage prod
```

`pnpm --filter @waystone/flags run secrets` creates an ignored, owner-readable `apps/flags/.env` with two random keys and refuses to overwrite a file. Securely back up **both** values. The standalone script sets `WAYSTONE_BRIDGES={}`. A disconnected deployment buffers up to 64 MiB of recent exports per environment in D1, with [72-hour expiry and eviction reporting](../../docs/deploy.md#acceptance-and-recovery). Alchemy reads them as redacted Worker secrets. The production stack uses `Cloudflare.state()`, which may prompt to bootstrap an account-level state store. Check the target account and stage before accepting a plan. After deployment, use the returned Worker URL and the production `ADMIN_TOKEN`.

Optionally configure `WEBHOOK_HOSTS` as an allowlist of comma-separated HTTPS hostnames. The production stack provisions a one-minute cron to deliver queued webhooks and exports and purge expired evaluation, receipt and audience data. To manage flags declaratively, deploy the [separate Alchemy release stack](docs/alchemy.md). For upgrades, update local snapshot consumers to the 0.3 SDK before publishing configurations with 0.3 fields.

**Operating boundaries**

- The console keeps the current credential in tab-scoped session storage. `ADMIN_TOKEN` grants owner access across all environments. Reserve it for bootstrap and policy management. Issue individual environment-scoped tokens through **Governance** and enable required approvals for production. Rotating the owner credential invalidates server keys and browser sessions. Revoke individual team credentials separately. Keep `UNIT_SECRET` stable for the lifetime of the D1 database. It pseudonymizes unit IDs per environment and experiment. Changing it breaks attribution and can double-count returning units.
- Separate environments share one database. Deploy separate Alchemy stages for stronger isolation. Monitor [D1 limits](https://developers.cloudflare.com/d1/platform/limits/) including the paid 10 GB per database and query duration. Reports group the rows of one experiment on demand. Large reports can delay writes. History and enrollments accumulate without automatic deletion. Plan capacity, backup and retention before production traffic.
- Application invocation logging and evaluation history start off. Monitor Worker errors, CPU, D1 size and query latency. The SDK can submit outcomes for any unit in its environment. Validate identities and outcomes in your application. Keep server credentials, targeting rules and full decisions out of client bundles. Expose only safe payloads via scoped browser sessions. Feature flags are unsuitable as an authorization boundary.

## Verify

Run the full suite from the repository root.

```sh
pnpm --filter @waystone/flags exec playwright install chromium
pnpm verify
```

The complete suite requires a .NET 8 or newer SDK with .NET 8 targeting packs. Set `DOTNET_ROOT` if needed. The tests use local workerd isolates, D1, Chromium and the local Alchemy CLI. No live Cloudflare account is required.

- `pnpm --filter @waystone/console test` runs the UI component and chart tests.
- `pnpm test:ui` builds the console and runs both Chromium suites. After building the assets, run either suite with `pnpm --filter @waystone/flags test:console` or `pnpm --filter @waystone/flags test:browser`.
- `pnpm --filter @waystone/flags test:alchemy` exercises the Alchemy CLI and local Iceberg service.
- `pnpm --filter @waystone/flags test:dotnet` packs the NuGet artifact under `packages/dotnet/dist` and runs the integration example.
