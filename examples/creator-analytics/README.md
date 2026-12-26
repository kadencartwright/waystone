# Creator analytics

Two podcast studios share a Worker. Each creator can share a five-minute viewer link to a seven-day listener chart. The viewer needs no session or JavaScript.

## Try it in 60 seconds

From the linked workspace with Bun and pnpm available, run

```sh
cd examples/creator-analytics
pnpm smoke
PORT=8787 bun src/Worker.ts
```

Open [the studio picker](http://localhost:8787/) and choose north or south. Copy the resulting URL into a private window. Hover over Wednesday to see zero listeners. Changing the tenant or series in the link returns 403. The fixture repeats by weekday, with twice as many listeners in south.

In a second terminal, try the creator API without storing cookies on disk.

```sh
base=http://localhost:8787
cookie=$(curl -si -X POST "$base/session?tenant=north" | awk -F'[ ;]' 'tolower($1)=="set-cookie:" {print $2}')
curl -s -b "$cookie" "$base/listeners"
curl -s -b "$cookie" -X POST "$base/grant"
curl -s -b "$cookie" -X POST "$base/digest"
curl -s -b "$cookie" -X POST "$base/digest"
curl -s -b "$cookie" -X POST "$base/alert"
curl -s -b "$cookie" -X POST "$base/revoke"
```

The second digest returns `duplicate`. Revocation invalidates every north viewer link. Bun serves HTTP only. The Alchemy stack configures a daily 13:00 UTC cron. The Worker uses Chicago dates for daily alerts and Monday week identifiers for digests. The first tick each week sends the preceding seven closed days. An alert fires below three unique listeners yesterday and rearms at three or more.

## What this demonstrates for a PostHog migration

The benefit for a creator product is owning the reporting contract in application code. Run `pnpm typecheck`, `pnpm test` and `pnpm smoke` to check these guarantees locally without a PostHog project, cloud credentials or mail provider.

- **Complete reports.** The endpoint deduplicates listeners by Chicago date across both DST transitions. Every date needs independent coverage evidence. A covered empty day is zero. Missing coverage, backend failure and samples over 20 minutes old produce HTTP 503 with a typed reason.
- **Tenant isolation.** Session authorization and signed viewer checks happen before cache lookup. The HMAC binds the tenant, board revision, series, expiry and revocation epoch. Opt-out increments the privacy revision and invalidates pending cache writers.
- **Delivery behavior.** Failed or stale reads leave subscription state intact. Pending sends keep the same delivery ID through retry and check destination access again. The local outbox deduplicates by ID. Supply `createProduct({ email })` to route messages to another transport.

These tests establish the example's behavior. They make no claims about feature availability in other products.

## Local scope

Use only with synthetic data on a trusted machine. The studio picker lets anyone sign in as either creator. Keys, sessions, coverage fixtures, privacy settings, delivery state and the outbox are local to one isolate. Restarting clears them. For production, connect authenticated membership, a shared signing key and revocation store, real warehouse coverage, durable serialized subscriptions and a delivery provider that honors the delivery ID.
