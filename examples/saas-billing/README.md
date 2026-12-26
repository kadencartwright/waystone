# SaaS billing in one Worker

## Try it in 60 seconds

From this directory in the linked workspace, use Bun and pnpm. No Stripe keys, Cloudflare account or running server are needed for the checks.

```sh
pnpm smoke
pnpm test
pnpm typecheck
```

The smoke run feeds a pricing view and an aggregate-generated payment into SQLite, checks one conversion, compiles the same funnel for Basin, and requests the customer chart. Tenant A sees $24, $48 and $72. Tenant B's request for A returns 403 with zero additional cache reads.

To open the local Worker, run `PRODUCT_PASSWORD=local-demo pnpm dev`. Use the loopback URL Alchemy prints. The sample passwords are for local use only.

- Sign in with **A / local** for the customer chart. In a separate private browser session, use **B / local**. Visit `/usage?tenantId=A` as B to see the denial. Each customer's own `/usage` returns daily cents and an SVG.
- Sign in with **demo / local-demo** for the operator view. Click **Allow analytics**, **View pricing**, then **Pay $24**. Open the private event explorer and refresh after the projection commits. Inspect the properties on `OrderPaid`. **Withdraw** revokes analytics consent.
- The simulated payment exercises Tenant A's domain projection. The revenue chart uses a separate, repeatable three-day Stripe fixture, so clicking Pay doesn't change historical invoices.

## What this demonstrates

A team using PostHog for a similar workflow might sync invoice rows into a second warehouse and build separate access controls for customer reports. Here the app processes normalized Stripe deliveries directly, without an external row-sync job or its associated fees. The example makes no pricing or infrastructure cost comparison.

- **Revenue** comes from paid invoices only. Delivery IDs suppress retries. A void writes a versioned tombstone so a delayed payment cannot restore revenue. For live use, verify Stripe signatures, derive the tenant from trusted account mappings, and persist delivery IDs and invoice state atomically. The fixture is in memory.
- **Conversion** uses the same customer identity for browser and Domain events. Only plan and cents leave the order as analytics properties. SQLite executes the funnel locally. Basin SQL is compiled offline.
- **Access** comes from the authenticated session. The endpoint authorizes before reading a tenant-scoped cache. Missing days, failed queries and stale snapshots return 503 without a value or chart. The app uses the product explorer's built-in `ProductConsole.from` client with an explicitly query-only Domain API. The Worker restricts the explorer, RPC and capture controls to the operator.
