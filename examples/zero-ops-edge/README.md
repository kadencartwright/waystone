# Zero-ops docs edge

One Worker serves a tiny docs site, collects first-party events and hosts a private explorer and MCP endpoint. A Durable Object in the same Worker handles transactional writes and alarms. Ordinary page views bypass it.

## Run in 60 seconds

From the linked Waystone workspace with Bun and pnpm available, run

```sh
cd examples/zero-ops-edge
pnpm smoke
pnpm test
pnpm typecheck
```

No cloud credentials, account, network services or deployment are needed for these checks. Smoke runs the same scenarios as the suite against fresh in-memory SQLite databases for operational D1 and the local Basin lake. The suite also builds the browser assets and checks route authentication.

## What this proves for a team considering PostHog

If most traffic is anonymous docs reading, you can keep the collector on your own origin, choose which events deserve transactional persistence, and inspect the cost and privacy boundaries in code. These measurements cover this example only. They do not benchmark PostHog, predict a cloud bill or establish feature parity.

| Local check | Measured behavior |
| --- | --- |
| First-party telemetry | The minified SDK measured 768 B gzipped with Bun 1.4.5. After consent, 1,000 SDK requests to `/_product/e` produce 1,000 lake rows and zero operational D1 writes. Primary consent reads, Worker calls and lake ingestion still cost resources. Direct sends can be lost. |
| Server events | 50 `ApiKeyCreated` events produce 50 matching receipt and outbox pairs before delivery. A competing ownership claim rolls back the whole batch. No key material is collected. |
| Crash recovery | `DemandScheduler` arms a permit before commit. A lost prompt wake and a reset after send but before checkpoint leave one physical event and one logical result in this run. The barrier rechecks visibility before resending. Physical retries remain possible in general. |
| Idle day | With `preArmedPermit`, the stack has no cron. After recovery and compaction, the simulated clock advances 24 hours with no scheduled alarms or lake scans. |
| Identity and consent | Device 42 and account 42 remain distinct until a trusted server event links them. Withdrawal hides linked rows before the lake catches up. Old revisions cannot grant access again. |
| Private reads | The static Effect UI explorer uses a one-shot HTTP query with no idle socket. MCP exposes only event names and counts from the latest 100 visible rows. An unapproved column or sensitive reply field fails schema validation. |

## Try the Worker locally

For the optional local Alchemy runtime, set a throwaway ASCII password and run

```sh
PRODUCT_PASSWORD=docs-local pnpm dev
```

Open the printed loopback URL and sign in as `operator` with password `docs-local`. Choose **Allow analytics**, then open `/_product/console`. Refresh to query again. Choose **Withdraw** on the docs page and refresh the explorer to check suppression. This demo uses one fixed operator, account and device. Replace that authentication and the local Vault root storage before real use.

The docs page loads `/_product/waymark.js` and obtains a consent epoch from `/_product/session`. Browser POSTs require a matching Origin. For example, run these requests from the docs page's developer console.

```js
const post = (path, body) => fetch(path, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
}).then(response => response.json())

// Start with device analytics enabled on the page.
await post("/_product/privacy", {
  principal: "account", purpose: "analytics", revision: 0, permission: "grant"
})
await post("/demo/api-key", {}) // Simulates the trusted event and links the device.
```

The privacy endpoint accepts `device` or `account` and separately sequences `measurement`, `personalization`, `outreach` and `analytics`. Only analytics authorizes capture. Supply the last returned revision for each principal and purpose. The hosted Streamable HTTP MCP URL is `/_product/mcp` on the same origin with the same Basic authentication. The test initializes a session, lists tools and calls the only approved query with `{"input":{}}`.

## Erasure has a stopping point

Calling `await post("/_product/erase", {})` is terminal for both demo identities. The saga blocks all purposes first. It returns HTTP 202 with `blocked` while event, profile or link payloads await delivery. Retry after the indicated delay to resume from the stored checkpoint. The saga removes operational profiles and links and shreds subject keys through Domain Vault. Terminal consent fences and delivery receipts remain. The test interrupts the saga and verifies a previously sealed field can no longer be opened.

`operationally_purged` leaves lake data, retained snapshots and backups unverified. The example supplies no lake rewrite or physical inventory. Even after a rewrite, `historical_verified` requires evidence that all snapshots were checked and zero copies remain. Withdrawal and key shredding alone cannot establish that.
