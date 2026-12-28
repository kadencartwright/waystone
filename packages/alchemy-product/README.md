# @waystone/alchemy-product

Capture typed browser and Domain events in an Alchemy application and inspect them through a private Effect UI.

## Declare what can leave the application

```ts
import { Identity, ProductEvent } from "@waystone/alchemy-product"
import { define } from "@waystone/alchemy-product/Cloudflare"
import * as S from "effect/Schema"

const ids = Identity.namespaces("device", "customer")
const product = define({
  project: "bookshop",
  tenant: "demo",
  events: [ProductEvent.browser("page_view", { path: S.String })],
})
```

Use `ProductEvent.from` to project a Domain event. Supply a stable event ID, tenant and subject, and explicitly allow each exported property. Pass the original envelope time on retries. Only trusted server code may supply identity links, profile changes or server events. A capture's subject comes from the authenticated host. The example uses one fixed tenant and one operator.

## Storage and delivery

| Path | Behavior |
| --- | --- |
| Browser | The same-origin SDK keeps up to 256 events in memory. Retries reuse each UUID. Withdrawal, logout, session change and page exit discard the queue. Direct events check consent on the primary and skip operational D1 writes. |
| Transactional | A single D1 batch checks consent and profile versions, records a 72-hour idempotency receipt, applies changes and appends to the outbox. A conflicting digest for the same producer and UUID returns a conflict. |
| Delivery | A Durable Object drains both lanes. The cursor advances only when a bounded SQL query confirms every expected ID. Physical retries are possible. The scoped query ranks duplicates before filtering the report window. |
| Explorer | The private console issues a one-shot Domain query for up to 100 recent events. It rechecks current grants and linked owners against primary D1 before serving any rows. Refresh to see changes. |

Operational D1 holds the current consent fence and the transactionally appended receipt history travels through `changes_v1`. The Domain model contains a project registry and a read query. It does not maintain a separate copy of the consent ledger. An erase decision is terminal for that subject and purpose. Suppression does not physically purge old files, backups or previously returned pages.

The default `repairSweep` mode performs one hourly D1 batch to discover abandoned work and clean expired receipts. It issues no idle lake queries. Pass `{ mode: "preArmedPermit" }` to `stackProps` to omit the cron and require a durable alarm before a transactional write can commit. A strict-mode alarm fences old writers before checking for work.

## Staged rollouts

Apply [the rollout migration](migrations/0003_rollouts.sql) and add a policy to the Cloudflare product settings. Each policy creates a boolean flag with a `control` fallback and a `candidate` variant. Give it a key distinct from static flags. Staff membership and telemetry health come from the host.

```ts
import { define } from "@waystone/alchemy-product/Cloudflare"
import { mountOtlp } from "@waystone/alchemy-product/Cloudflare/Mount"
import { rolloutOtlpPolicy } from "@waystone/alchemy-product/Otlp"

const product = define({
  project: "bookshop",
  tenant: "demo",
  events: [],
  rollouts: [{
    flag: "checkout",
    revision: checkoutReleaseDigest,
    generation: 1,
    audience: id => pilot.has(id) ? "employee" : team.has(id) ? "team" : "sample",
    healthy: async () => telemetry.hasFreshHeartbeat(),
  }],
})
const app = product.live(env, alarm)
const traces = mountOtlp(rolloutOtlpPolicy(), app, { authorize: verifyGateway })
const assignment = await app.rollouts.assign("checkout", visitor)
```

Use a unique lowercase 64-character hex digest for each flag release. Increase the generation on every deployment that changes its release or policy. A new generation starts off. Its first promotion fences older generations. The same subject stays in the same percentage bucket through both ramps.

Use a stable server-issued pseudonymous visitor ID (32 hex digits, excluding the all-zero ID). Check the assignment at the gateway and attach the returned fields to the corresponding OTLP `exposure` or `request` span. Route private OTLP/HTTP JSON requests to `traces` and authenticate the sender. The analytics grant must belong to that same visitor. Browser events cannot advance a rollout. Ordinary flag reads use `app.evaluate` or `GET /_product/flags`.

| Current stage | Candidate traffic | Evidence required to advance |
| --- | --- | --- |
| off | None | Healthy telemetry |
| employee | Pilot employees | 1 distinct candidate visitor |
| team | Pilot and team | 2 distinct candidate visitors |
| 5% | Staff and a stable 5% sample | 3 distinct non-staff candidate visitors |
| 25% | Staff and a stable 25% sample | 3 distinct non-staff candidate visitors |
| 100% | Everyone | Final stage, guardrails remain active |

Every advance requires healthy telemetry and an operator decision. Each stage starts with zero credited visitors. D1 retains at most the required sample for each gate, removes withdrawn visitors, and clears the sample on transition. A trusted candidate error or a duration of at least 2,000 ms stops the rollout in the same D1 transaction as its capture receipt. A failed capture due to a storage error attempts a separate emergency stop. If D1 itself is unreachable, the gateway must serve control on errors. Turn off any downstream decision caching for these flags.

The host's health probe should check recent end-to-end delivery independently of candidate traffic. Active assignment, status, promotion and coordinator repair check health. A false result, exception or two-second timeout stops an active stage. Use `app.rollouts.snapshot(flag)` for a read without a probe or side effects. Schedule status checks if you need detection during idle periods between repair sweeps.

Use an authenticated operator session with the existing product mount. `GET /_product/rollouts/checkout` returns stage, version, gate progress, next stage and up to 100 audit entries. Send a same-origin POST to that path with the returned `revision`, `generation`, `version` and a `target` equal to `nextStage` or `"off"`. Stale writes and skipped stages return HTTP 409. The emergency stop bypasses telemetry. The host supplies the operator ID from the authenticated session.

## Local tests

From this package directory, run `pnpm test` with Bun installed. The suite covers crash recovery, byte limits, retries, scoped queries, consent, browser builds, and a one-day idle simulation. The SQLite provider only implements a subset of DataFusion. A separate local D1 database plays the role of the lake inside workerd.

For the offline visual SQL parity test and the optional full Iceberg comparison, install `uv` and cache the pinned Python 3.12 script dependencies once while online.

```sh
uv sync --script node_modules/@alchemy.run/cloudflare/scripts/local-basin.py
TEST_ICEBERG=1 pnpm test
```

The test starts an authenticated loopback process with `uv run --offline` in a temporary directory. It compares a two-table query with a checked-in Waystone reference fixture. The default suite covers 0, 64 and 65 denied subjects. The Iceberg run covers the 65-subject join case.

## Cloud deployment boundary

The live branch of [stackProps](src/Cloudflare/Stack.ts) declares one operational D1 database, an R2 catalog and two private stream/sink/pipeline chains for `product.events_v1` and `product.changes_v1`. The host Worker supplies its Domain and coordinator bindings. The local lake database exists only in dev.

Live operation requires deployment credentials, `BASIN_CATALOG_TOKEN` for the sinks, `BASIN_SQL_TOKEN` for reads, and a replacement for the example's `PRODUCT_PASSWORD` authentication. Check quotas and token scopes before provisioning. The example assumes a limit of 20 per resource type and conservatively reserves two new slots per type even on an unchanged plan. Override `limits` to match the account.

The live coordinator waits 330 seconds for a 300-second rolling sink before verifying a page of up to 100 transactional rows per lane by default. Set `batchLimit` on `define` to change the page size for both lanes. This bounds repeated scans but can build backlog under sustained traffic. Direct browser sends bypass that checkpoint. The generic barrier accepts an optional catalog snapshot hint. The example relies on timed verification, without granting the Worker a catalog token.

The cloud path has not been deployed or benchmarked. Check actual quotas, pipeline delivery, backlog growth, scan charges and replacement behavior on an isolated stage before production use.

## Visual reports and warehouse data

Use `Insight.define` and `Insight.compile(spec, "sqlite" | "basin")` from `/Insights`. Each plan pins one evaluation instant for `sql` and `drill(label, series)`. Bind the event relation to a tenant-scoped, consent-filtered source with `user_id`, `event`, `timestamp` in milliseconds, JSON `properties`, and `session_id` for session paths. UTC and America/Chicago support day and Sunday-based week buckets. Basin supports path pairs. JSON journey aggregation is SQLite-only.

Use `/Warehouse` to declare sources and models. Feed `WarehouseSource.fromStripe` verified events, persist its delivery IDs and rows together per Stripe account, and supply a source version function when updates can share a creation second. Equal versions prefer deletion. Reconcile through the same ingestion function. For D1, use an indexed, unique, increasing integer cursor on a change log with string keys and 0/1 tombstones. Advance the checkpoint after consuming each page. `WarehouseModel.define` returns dependency order. Rebuild a keyed model when `canIncrement` returns false.

An endpoint's `authorize` returns false or a server-derived scope. Use a unique endpoint name, JSON inputs, and a separate authorization scope for every distinct visibility policy. Advance the durable privacy revision on every withdrawal or erasure and invalidate the tenant in each active cache. The bounded cache is local to its isolate. Freshness and cutoff timestamps use milliseconds. For complete reports, supply inclusive ISO calendar dates and explicit per-day coverage. Issue embed grants from a trusted host with a board-specific HMAC key and a durable revocation epoch. The maximum lifetime is 15 minutes.

## Operations and presentation

- Use `/Delivery` with a scheduler that serializes ticks per subscription. Persist state for production. Webhook receivers should deduplicate on the idempotency key. Email includes the same delivery ID in a header and can still arrive twice after a crash.
- In `/Privacy`, persist sequenced receipts atomically. Serialize erasure per subject and make each checkpointed operation safe to replay. Supply a physical history verifier only when the storage provider can account for all retained snapshots and copies.
- `AnalyticsMcp.serve` in `/Mcp` returns Effect HTTP and stdio layers. Provide the Domain implementation and authentication middleware. Approve explicit result fields using dotted paths. Only queries and explicitly approved proposal commands named `Propose…` are eligible.
- `/Charts` renders SVG and escaped figures without dependencies. Mount the query services from `ProductConsole.from(api).session(tenant, user)` in `/Console`. Remount on a session change and discard the previous UI.
