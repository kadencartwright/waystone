# Waystone & `@waystone/alchemy-product` Examples

Five runnable showcase apps built directly on `@waystone/alchemy-product` and Alchemy's Cloudflare, Basin, D1, and Domain primitives — led by **Cadence**, an intensive multi-surface Effect UI reference application, alongside four focused unit-scale examples. Every example runs offline with no cloud account, Stripe keys, mail provider, or external SaaS project.

## Flagship Full-Stack Reference App

| Example | What it proves | Key `@waystone/alchemy-product` primitives | Run locally |
| --- | --- | --- | --- |
| [cadence](cadence/README.md) | **Full-stack Effect UI audio-learning & membership platform** — three live Effect UI surfaces (Listener, Growth Studio + Content Explorer, Live Ops Inspector) on one Worker and one browser SDK: 16 playable audio previews, 12 validated flags (entitlements, multivariate JSON payloads, `Flagship` kill switch), browser-driven rolling cohorts (`upgrade_modal_interacted@1` flipping the end-of-episode experience in real time) alongside server-only entitlement cohorts (`paid_subscribers@1`), 0-D1 playback heartbeat streaming, AND/OR Content Shareability Explorer + CSV export, SQLite/Basin funnel, `ReviewGate` independent promotion, signed creator embeds, weekly digests/alerts, Domain Vault erasure, and hosted MCP (`120` listeners, `6,785` events). | Full `@waystone/alchemy-product` surface + native `effect/ui` & `effect/ui/html` | `pnpm --filter @waystone/example-cadence build && pnpm --filter @waystone/example-cadence smoke` |

## Focused Showcase Matrix

| Example | What it proves | Key `@waystone/alchemy-product` primitives | Run locally |
| --- | --- | --- | --- |
| [saas-billing](saas-billing/README.md) | **Zero-ETL Stripe + Domain funnel & tenant usage API** — processes Stripe invoices directly (no row-sync ETL tax), projects allowlisted `OrderPaid` properties with the same customer ID as browser `pricing_viewed`, compiles one funnel across SQLite & Basin SQL, and serves authorized tenant SVG usage charts with 403/0-cache-read isolation and fail-closed 503 coverage checks. | `ProductEvent`, `ProductEvent.from`, `Insight.define`, `WarehouseSource.fromStripe`, `AnalyticsEndpoint`, `QueryCache`, `renderTrendSvg`, `ProductConsole` | `pnpm --filter @waystone/example-saas-billing smoke` |
| [checkout-experiment](checkout-experiment/README.md) | **Rendered-only A/B, rolling audiences & reviewed promotion** — prevents prefetch exposure pollution (only matching render confirmations enroll), enforces exact window boundaries & immutable randomization units across identity links, expires rolling audiences without a cleanup cron, and requires independent `ReviewGate` approval pinned to evidence revision while preserving partial-rollout eligibility (`#41`). | `Flag`, `Study`, `Metric`, `Audience`, `Release`, `ReviewGate`, `Flagship`, `ProductEvent.from` | `pnpm --filter @waystone/example-checkout-experiment smoke` |
| [creator-analytics](creator-analytics/README.md) | **Embedded dashboards, DST-safe calendar series & digests** — serves multi-tenant creator dashboards and signed 5-minute zero-JS SVG embed links with tenant-first authorization, America/Chicago DST-safe calendar completeness (covered zero vs fail-closed 503), privacy-revision cache fencing, and idempotent weekly digests & threshold alerts. | `AnalyticsEndpoint`, `DashboardEmbed`, `QueryCache`, `DashboardDigest`, `InsightAlert`, `Transport`, `renderTrendSvg` | `pnpm --filter @waystone/example-creator-analytics smoke` |
| [zero-ops-edge](zero-ops-edge/README.md) | **0-D1 telemetry, chaos recovery, privacy/erasure & MCP** — serves a **768 B gzipped** first-party SDK where 1,000 browser events write 0 operational D1 rows, batches transactional server events atomically via `D1.AppendOutbox`, recovers from lost wakes and mid-send crashes with 0 idle scans over 24h (`preArmedPermit`), enforces staged erasure with Domain Vault shredding (`operationally_purged`, never falsely claiming `historical_verified`), and hosts a zero-socket console + schema-checked Streamable HTTP MCP endpoint. | `ProductCoordinator`, `D1.AppendOutbox`, `DemandScheduler`, `Subject.erase`, `Domain/Vault`, `ProductConsole`, `AnalyticsMcp` | `pnpm --filter @waystone/example-zero-ops-edge smoke` |

## Run all examples

From the repository root (after `pnpm install --frozen-lockfile --offline`):

```sh
# Typecheck, build, and test all five examples
pnpm --filter "./examples/*" typecheck
pnpm --filter "./examples/*" build
pnpm --filter "./examples/*" test

# Run every smoke script
for app in cadence saas-billing checkout-experiment creator-analytics zero-ops-edge; do
  pnpm --filter "@waystone/example-$app" smoke
done
```

Each example also includes an `alchemy.run.ts` stack and a `pnpm dev` entry point for interactive loopback exploration; see each example's README for demo credentials and local-only caveats.
