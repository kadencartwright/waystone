# Browser delivery and operational data

## Scoped browser SDK

Run `pnpm --filter @waystone/browser build` at the repository root. Install the package from `packages/browser/dist` in your web app. Add `@openfeature/web-sdk` only if using the OpenFeature entry point.

1. Enable **Browser access** in each relevant flag's Settings. It starts off. Only allow values that can be publicly inspected by a visitor. Every variable in an allowed variant is visible.
2. In your application backend, create an authenticated same-origin endpoint that uses the [server SDK](sdks.md#browser-sessions). Use your application's signed-in subject and allowlist. Ignore visitor-supplied IDs, attributes, keys and origins. Return the session over HTTPS with `Cache-Control: private, no-store`.
3. Initialize the browser client once for the signed-in user. Reset it immediately on logout, account changes or permission changes. Refresh after any such change. Unsubscribe on teardown.

```ts
import { createBrowserClient } from "@waystone/browser"

const flags = createBrowserClient({
  origin: "https://flags.example.com",
  environment: "production",
  session: async () => {
    const response = await fetch("/api/flag-session", {
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
    })
    if (!response.ok) throw new Error("Session unavailable")
    return response.json()
  },
  pollMs: 60_000, // omit for manual refresh only
  onError: () => console.warn("Flag refresh failed"),
})

const unsubscribe = flags.subscribe(() => {
  const label = flags.variableValue("checkout-label", "Subscribe")
  const days = flags.variableValue("trial-days", 0)
  console.log({ label, days })
})
await flags.start()
const enabled = flags.flagValue("welcome", false)
const assignment = flags.decision("checkout-offer")

// Call on teardown.
unsubscribe()
flags.close()
```

The server issues an AES-GCM encrypted credential bound to an environment, exact application origin, context, permitted flag keys and an expiration time. Ordinary sessions receive only enabled flags that match a rule and allow browser access. Browser clients never receive the SDK key, full flag definitions, rule names, context or randomization ID. A scope can cover up to 100 keys and 8 KiB of session data. The default lifetime is 15 minutes, with a one-hour maximum. The browser keeps credentials and decisions in memory. `refresh()` obtains a new credential near expiry. Failed refreshes can leave the last good values available until expiry. Reading missing values returns the supplied code default. The default client performs no background polling.

The session credential is a bearer token. Anyone who obtains it could replay requests through a non-browser client. Origin checks isolate browser applications. Enforce authorization in your backend. Use short lifetimes for sensitive changes. Disabling browser access takes effect on the next successful evaluation. Browsers cannot erase previously delivered values. Only HTTP loopback origins are accepted for local testing.

The server grants read-only sessions by default. With `allowEvents: true`, a browser may call `flags.expose(key, assignment)` and `flags.track(key, assignment, metric, { value, eventId })` for its own current assignment. Omit the last argument for binary events. Keep the assignment returned at delivery time. The Worker recomputes the assignment, obtains the subject from the sealed session and applies normal deduplication. Use the server SDK for trusted outcomes such as purchases, for delayed conversions and for attribution after a test ends. Client event submission relies on the visitor to report truthful outcomes.

### Local development previews

A [dedicated development client](sdks.md#personal-development-overrides) can issue a read-only preview for its configured developer. Create the client in trusted backend code and pass the context from the signed-in application session. Pick the origin, flags and variants on the server.

```ts
const preview = createClient({
  origin: "http://localhost:8787",
  environment: "development",
  key: process.env.DEVELOPMENT_SDK_KEY!,
  developmentOverrides: { subject: "dev-alice", variants: { "checkout-offer": "month" } },
})

const grant = await preview.browserSession(verifiedContext, {
  origin: "http://localhost:5173",
  keys: ["checkout-offer"],
  ttlSeconds: 300,
})
```

Return the complete grant from your authenticated session endpoint. The browser SDK and web OpenFeature provider use the ordinary session factory with the same development environment. A preview is limited to `local`, `dev` or `development` and an exact loopback application origin. Every overridden flag must have browser access and appear in the grant. The Worker verifies those constraints when minting the token and on each read. Removing a selected variant or its browser visibility invalidates the preview on the next read.

The preview can select a disabled or zero-weight variant for the exact subject. It leaves published policy and other users unchanged. Check `flags.snapshot()?.development` and `flags.decision(key)?.overridden` to label previews. These sessions omit experiment IDs and produce no rendered evidence, captures, measurements or evaluation history. Use a fresh ordinary client and credential to resume normal traffic. Independent application telemetry must be configured separately.

### OpenFeature

Register `new FlagstoneWebProvider(options)` from `@waystone/browser/openfeature` with `OpenFeature.setProviderAndWait` from `@openfeature/web-sdk`. It accepts the same options as `createBrowserClient`. Resolve a flag by its key or one of its variables with a `variable:` prefix. When OpenFeature changes context, the provider resets and requests a new session. Context values from the browser do not override authenticated server attributes. The [OpenFeature web SDK](https://openfeature.dev/docs/reference/sdks/client/web/) and [server integration](sdks.md) use separate providers.

## Evaluation history

In **Analytics**, set a percentage and retention duration, save the settings to the draft and publish. A deployment starts with history off. An example release setting is `"analytics": {"sampleRate": 100, "retentionDays": 7}`. The rate uses basis points, so this records 1% of subjects. Select the smallest useful rate. At full traffic, a small number of large flags can exhaust D1 storage quickly. Use the [calculator](cost.md) with the observed decision size.

- Sampling uses a stable HMAC of subject ID and environment. All included remote decisions in one call share an event. Reports show observed counts. They do not extrapolate to the unsampled population.
- Data includes time, source, version, pseudonymous subject, flag, variant, rule or reason and experiment ID. No raw context, unit ID, trace or payload is stored. Keep personally identifying information out of names and keys. A subject ID entered for lookup is sent in a POST body and hashed on the Worker.
- The dashboard shows daily counts, distinct reach, how many decisions actually served a rule, and the latest 100 matching decisions. Dates use UTC. The live view polls every 15 seconds while open. Reports query D1 on demand, including array expansion for each sampled call. Limit the time range if large reports delay other work.
- The simulator, private snapshot reads and OpenFeature server evaluations are local and never recorded. Analytics is best effort. Randomized experiment exposure and conversion recording is separate and independent of sampling.
- Retention ranges from 1–90 days and is fixed for each record at insertion. Expired entries disappear from reports immediately. The production cron deletes up to 5,000 expired rows per minute. Set a sustainable rate and monitor backlog, especially above 7.2M sampled calls per day. History, approvals, numeric observations and experiment enrollment records have separate lifetimes and no scheduled deletion.

## Release webhooks

1. Set `WEBHOOK_HOSTS` in the Alchemy environment to a comma-separated list of exact approved hostnames. Use destinations under your control. Deploy the Worker to apply the allowlist. Unset means no permitted destinations.
2. Open **Integrations** as owner or admin. Enter the complete HTTPS endpoint URL. Use the default port and exclude user information, query parameters and fragments. Store the displayed signing secret immediately. It is only shown once. Saving again rotates the secret and cancels pending deliveries.
3. Every publication, including approved releases and rollbacks, queues a `release.published` event in the same D1 transaction. The payload contains only `id`, `type`, `environment`, `version` and `createdAt`. A receiver can fetch a specific release using a separate viewer credential if needed.
4. Verify the raw POST body and reject stale timestamps. Deduplicate by the signed body's event ID, such as `production-12`. Only acknowledge with a 2xx status once handling is durable. Delivery is at least once and ordering is not guaranteed.

```ts
import { createHmac, timingSafeEqual } from "node:crypto"

function verify(headers: Headers, rawBody: string, secret: string) {
  const time = headers.get("Flagstone-Timestamp") ?? ""
  const signature = headers.get("Flagstone-Signature") ?? ""
  if (!/^\d+$/.test(time) || Math.abs(Date.now() / 1000 - Number(time)) > 300) return false
  if (!/^v1=[a-f0-9]{64}$/.test(signature)) return false
  const expected = createHmac("sha256", secret).update(time + "." + rawBody).digest()
  return timingSafeEqual(expected, Buffer.from(signature.slice(3), "hex"))
}
```

The production [Cloudflare Cron Trigger](https://developers.cloudflare.com/workers/configuration/cron-triggers/) runs every minute. Each invocation claims up to 12 deliveries with a two-minute lease. Redirects are rejected. Timeouts and non-2xx responses retry after 1, 2, 4, 8 and 16 minutes. After six failed attempts the admin can retry from **Integrations**. The local development stack leaves scheduling off to prevent accidental external delivery. Automated tests use an in-process receiver.
