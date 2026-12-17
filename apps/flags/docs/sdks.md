# Waystone SDKs

Use an environment's server SDK key only in trusted code. Run `pnpm install --frozen-lockfile` at the Waystone repository root, then `pnpm --filter @waystone/server build`. In the consuming project, install the local package and the peers needed for your chosen entry points.

```sh
pnpm add /absolute/path/to/waystone/packages/server/dist
pnpm add effect@^4.2.1
pnpm add @openfeature/server-sdk@^1.23.0
```

The Promise entry point needs neither peer. All network calls require HTTPS except on loopback. Flag requests default to a three-second timeout and named queries to fifteen seconds. Both reject redirects. A server credential grants access to the environment's targeting rules and measurement endpoints. Leave that credential, raw identifiers and full decisions out of browser responses. Browser sessions are described below.

## Effect first

Use `Flagstone` as an Effect 4 service. Build its layer once per environment and keep it alive for the lifetime of a backend. The layer accepts a string or `Redacted<string>` key. Each operation is lazy. Interruption cancels its underlying request.

```ts
import { Effect, Redacted } from "effect"
import { Flagstone, variablesFor, type Context } from "@waystone/server/effect"

const live = Flagstone.layer({
  origin: "https://flags.example.com",
  environment: "production",
  key: Redacted.make(process.env.FLAGSTONE_KEY!),
})

const checkout = (context: Context) => Effect.gen(function* () {
  const flags = yield* Flagstone
  const result = yield* flags.evaluate(context, { keys: ["checkout-offer"] })
  const offer = variablesFor(result)
  return {
    label: offer.variableValue("checkout-label", "Subscribe"),
    days: offer.variableValue("trial-days", 0),
    badge: offer.variable("show-badge", false),
  }
})

const offer = await Effect.runPromise(
  checkout({ id: "visitor-42" }).pipe(Effect.provide(live)),
)
```

Use `yield* make(options)` from the same module to construct a standalone client inside an Effect without provisioning a layer. To replace the service for testing, use `Layer.succeed(Flagstone, implementation)` with a `FlagstoneService` implementation. No service method implicitly records an experiment exposure.

### Error handling

| Typed failure | When it occurs |
| --- | --- |
| `FlagstoneConfigError` | Invalid origin, environment, key format, timeout or refresh interval during construction |
| `FlagstoneRequestError` | Network failure, invalid response or HTTP failure. `operation` names the request and `status` is available on HTTP errors |
| `FlagstoneLocalError` | Invalid local evaluation or a missing or expired snapshot passed to `local` |

Use `Effect.catchTag` to decide which failures your application can tolerate. The following example uses an in-code offer when the service cannot be reached. A response with an HTTP status remains an error, so a bad key or malformed request is visible.

```ts
const resilient = checkout({ id: "visitor-42" }).pipe(
  Effect.catchTag("FlagstoneRequestError", (error) => {
    if (error.status !== undefined) return Effect.fail(error)
    const defaults = variablesFor(undefined)
    return Effect.succeed({
      label: "Subscribe", days: 0, badge: defaults.variable("show-badge", false),
    })
  }),
)
```

### Named queries

Use a dedicated query key for each published query revision. Keep that key on the server and authorize access to the requested data before accepting parameters from a caller.

```ts
import { Effect, Redacted } from "effect"
import { makeQueryClient } from "@waystone/server/effect"

const playCount = Effect.gen(function* () {
  const query = yield* makeQueryClient({
    origin: "https://analytics.example.com",
    environment: "production",
    name: "play_count",
    version: 4,
    key: Redacted.make(process.env.PLAY_COUNT_QUERY_KEY!),
    params: { event: "text", days: "number" },
    decode: (row) => Number(row.count),
  })
  const result = yield* query({ event: "Play", days: 14 })
  return result.rows[0] ?? 0
})
```

The client infers input types from `params` and the row type from `decode`. Pass `{ refresh: true }` as a second argument to request fresh results. Interrupting the fiber aborts the request. Handle configuration errors with `Effect.catchTag("QueryConfigError", ...)`. Parameter validation, HTTP and decoding failures produce a `QueryRequestError` that omits request data and response contents. The Promise entry point exports `createQueryClient` for the same query contract.

### Snapshots and local reads

By default, layer construction performs no I/O. Call `yield* flags.refresh()` before `yield* flags.local(context)`. For a long-lived process, pass `refreshIntervalMs: 10_000` to `Flagstone.layer` to fetch the first snapshot during initialization and revalidate with ETags on a scoped fiber. The initial fetch must succeed. A later failure logs a warning and the loop retries after the next interval. Closing the layer interrupts the loop and any pending fetch. Use explicit refresh or remote evaluation for short-lived request handlers.

`local` fails after 30 seconds without successful revalidation unless given a different `maxAgeMs`. The convenience methods `variable`, `variableValue` and `allVariables` use the private snapshot and return code defaults or an empty map when it expires. Use `variablesFor(yield* flags.local(context))` to pin related reads to the same assignment. Local reads generate no evaluation history. For evaluation analytics use the remote `evaluate` path and enable sampling for the environment.

## Personal development overrides

Use a dedicated server client to preview complete variants for one subject. No flag edit, approval or published release is needed. The same option works with the Effect layer, Promise client and server OpenFeature provider.

```ts
import { createClient } from "@waystone/server"

const flags = createClient({
  origin: "http://localhost:8787",
  environment: "development",
  key: process.env.DEVELOPMENT_SDK_KEY!,
  developmentOverrides: {
    subject: "dev-alice",
    variants: { "checkout-offer": "month", "command-menu": "on" },
  },
})

const alice = { id: "dev-alice" }
const evaluation = await flags.evaluate(alice)
const days = flags.variableValue(alice, "trial-days", 0)
```

- Only environments named `local`, `dev` or `development` accept these options. Keep them in trusted local configuration. Recreate the client to change or clear the selections.
- Each refresh checks that every selected flag and variant exists. The subject matches an exact context ID. Other users, including members of the same group, retain normal assignment. Selected variants override targeting, disabled state and experiment allocation for that developer. Prerequisites and grouped variables see the selection.
- `evaluate` uses the private snapshot and refreshes it on demand. Use `fresh: true` for immediate revalidation. Call `refresh()` before using only synchronous methods. A forced decision has reason `override`. OpenFeature exposes `flagMetadata.overridden`.
- The entire client is read-only, including decisions that depend on an overridden flag. Evaluations have `development: true` and omit experiment IDs and units. `renderedFlags` returns an empty list. `expose` and `track` return false. Capture, identification and consent writes fail locally. A [read-only browser preview](delivery.md#local-development-previews) is available on loopback for the selected developer. Keep regular application traffic on a separate client.

## Experiments and measurements

After actually serving an assigned experience, log one exposure for each unit, including control. Persist the returned unit and experiment ID with the assignment. The unit can be a group ID. Reuse both values on conversion, even after the flag changes.

```ts
import type { Decision } from "@waystone/server/effect"

const delivered = (context: Context, decision: Decision) =>
  Flagstone.use((flags) => flags.expose("search-layout", context, decision))

const completed = (experiment: string, unit: string) =>
  Flagstone.use((flags) => flags.track(experiment, "task-completed", unit))

const purchased = (experiment: string, unit: string, orderId: string, amount: number) =>
  Flagstone.use((flags) => flags.track(experiment, "revenue", unit, {
    eventId: orderId, value: amount,
  }))
```

Configure the matching metrics first. Binary events omit `eventId` and `value`. Numeric events require both. Reuse the same stable ID on retry, even if a response was lost. The return value indicates whether the Worker recorded a new exposure or event. See the [measurement contract](api.md#measurement-contract) and [statistics guide](statistics.md).

## Promise compatibility

```ts
import { createClient, variablesFor } from "@waystone/server"

const flags = createClient({
  origin: "https://flags.example.com",
  environment: "production",
  key: process.env.FLAGSTONE_KEY!,
})
const result = await flags.evaluate({ id: "visitor-42" }, { keys: ["checkout-offer"] })
const days = variablesFor(result).variableValue("trial-days", 0)
```

The Promise client accepts the same evaluation, measurement and browser session arguments. Each network method accepts an optional final `AbortSignal`. Use `await flags.refresh()` to revalidate, then use synchronous `flags.local(context)`, `flags.variableValue(context, key, fallback)` or the other local readers. The Promise client starts no timers or background work. HTTP failures throw `FlagstoneError` with a status. Transport and timeout errors propagate separately.

## OpenFeature server provider

Register a `FlagstoneProvider` with the [OpenFeature JavaScript server SDK](https://openfeature.dev/docs/reference/sdks/server/javascript/). Register it once per long-lived backend for each environment. For multiple environments use separate OpenFeature domains.

```ts
import { OpenFeature } from "@openfeature/server-sdk"
import { FlagstoneProvider } from "@waystone/server/openfeature"

await OpenFeature.setProviderAndWait("production", new FlagstoneProvider({
  origin: "https://flags.example.com",
  environment: "production",
  key: process.env.FLAGSTONE_KEY!,
}))
const client = OpenFeature.getClient("production")
const context = {
  targetingKey: "visitor-42",
  country: "CA",
  groups: { workspace: { id: "studio-18", attributes: { plan: "pro", seats: 24 } } },
}
const offer = await client.getObjectDetails("checkout-offer", {}, context)
const days = await client.getNumberValue("variable:trial-days", 0, context)
```

The required `targetingKey` becomes the subject ID. The provider forwards `groups` as named entities and maps other top-level fields to user attributes. Dates use JSON serialization. A plain key looks up a flag. Prefix a named variable with `variable:` to resolve it separately. Unmatched variables use their supplied default. Raw flags keep their configured fallback. Unknown keys, mismatched types and invalid contexts follow the [OpenFeature provider error contract](https://openfeature.dev/specification/sections/providers/).

The provider fetches a private snapshot during initialization and revalidates it on the first evaluation after five seconds. Concurrent calls share a refresh. A failed refresh lets OpenFeature use its error default. Flag metadata carries the release version, flag key and experiment ID when enrolled. OpenFeature reads run locally without telemetry. For a measured test, use the native server SDK to retain the assignment and record its exposure and outcome.

## Browser sessions

Authenticate the visitor in your backend. Obtain the subject, attributes, allowed keys and origin from trusted application state. Only send the resulting short-lived session to that visitor using a private, non-cacheable response. Enable browser delivery on each allowed flag before using the browser SDK.

```ts
const session = await flags.browserSession({ id: "visitor-42" }, {
  origin: "https://app.example.com",
  keys: ["checkout-offer"],
  ttlSeconds: 600,
  allowEvents: false,
})
```

The Effect service uses the same arguments with `yield* flags.browserSession(...)`. The return value contains `token` and `expiresAt` in Unix milliseconds. The backend must verify identity again on renewal. A token is a bearer credential. Keep measurement authority on the server when event integrity matters.

## .NET 8 and later

Use a .NET 8 or newer SDK. Set `DOTNET_ROOT` if the executable is outside your normal path. From the repository root, build a local NuGet package with `pnpm --filter @waystone/dotnet pack:nuget`. To also start a temporary local Worker and D1 database and run a C# consumer, use the integration test. It packs the library as part of the test.

```sh
pnpm --filter @waystone/flags test:dotnet
```

In the consuming server project, install the generated package.

```sh
dotnet add package Waystone.Server --source /absolute/path/to/waystone/packages/dotnet/dist
```

```csharp
using Flagstone.Server;

using var flags = new FlagstoneClient(
    "https://flags.example.com", "production",
    Environment.GetEnvironmentVariable("FLAGSTONE_KEY")!);
var context = new FlagContext("visitor-42");
var result = await flags.EvaluateAsync(context, ["checkout-offer"]);
var label = result.VariableValue("checkout-label", "Subscribe");
var days = result.Variable("trial-days", 0);
```

Reuse one client per environment. The .NET SDK performs remote assignment and reads typed variables directly from the returned evaluation. It does not run a local snapshot evaluator. `ExposeAsync`, `TrackAsync` and `BrowserSessionAsync` support the same workflows as TypeScript. See the [NuGet package guide](../../../packages/dotnet/README.md) and [runnable integration example](../../../packages/dotnet/Flagstone.Integration/Program.cs) for cancellation, group contexts and numeric metrics.

## Capture an event once

For an experiment backed by event rules, use the same product events you use for analytics. The Worker checks the rule, release, rendered variant, source and assignment before accepting an exposure. A matching outcome can count only for an enrolled unit. Reserve `expose` and `track` for experiments using the manual measurement API.

```ts
import { createClient, renderedFlags } from "@waystone/server"

const client = createClient({
  origin: "https://flags.example.com",
  environment: "production",
  key: process.env.WAYSTONE_KEY!,
})
const user = { id: "account-42" }
const evaluation = await client.evaluate(user, { keys: ["search-layout"] })

// Call after rendering this specific decision, including an assigned control.
const shown = await client.capture(user, {
  uuid: "search-impression-247",
  event: "search_displayed",
  rendered: renderedFlags(evaluation, ["search-layout"]),
})
// Send from your backend after the purchase succeeds.
const purchase = await client.capture(user, {
  uuid: "payment-517",
  event: "order_paid",
  properties: { order_id: "order-517", amount: 29.99 },
})
```

Pass only keys that reached the user. The helper removes missing and unmatched decisions, even when a fallback has the control variant key. Omit the key if your application showed a code default. Outcomes do not need a fresh flag read. For group experiments, retain the original group in the trusted context.

A receipt contains `uuid`, `duplicate`, `enrolled`, `credited` and `warnings`. Check warnings even when capture succeeds. The receipt acknowledges the flags Worker's transaction. Ingestion and the Iceberg tables update asynchronously. Keep the same UUID and event body on retries. The SDK generates a UUID for a one-off call if omitted. Supply your own stable ID before sending events that must survive a lost response. Trusted `timestamp` values use Unix milliseconds. Set `sample: true` only with permission to retain a context for rollout previews.

The Effect entry point exports `Waystone` as an alias of `Flagstone` with the same lazy operations.

```ts
import { Waystone, renderedFlags } from "@waystone/server/effect"

const deliver = Waystone.use((client) => client.capture(user, {
  event: "search_displayed",
  uuid: "search-impression-247",
  rendered: renderedFlags(evaluation, ["search-layout"]),
}))
```

For a local snapshot, call `const enriched = await client.context(user)` when loading or refreshing the account. Evaluate with `client.local(enriched)` after refreshing the snapshot. Refresh the enriched context when traits or memberships change. It comes from the nearest replica. Right after a change, call `client.context(user, undefined, true)`, or `flags.context(user, { fresh: true })` in Effect, to read the primary. Local reads do no I/O.

### Identity, consent and browser sessions

On login, verify the account and bind the anonymous ID to the login session on your backend. Call `await client.identify(user, { anonymousId, set: { plan: "pro" }, uuid: loginEventId })` there. Send only a short-lived session with an exact origin and explicitly scoped keys to the browser. For browser collection, issue it with `allowEvents: true`. Browser-reported events are suitable only for metrics that permit this source.

Build the SDK with `pnpm --filter @waystone/browser build` at the repository root, then install `packages/browser/dist` in your frontend. Pass the [first-party collector](../../ingest/docs/sdk.md) for the same project to share session and consent state. The scoped endpoint receives each event once, so a second `waymark.capture` is unnecessary.

```js
import { createBrowserClient } from "@waystone/browser"

const browser = createBrowserClient({
  origin: "https://flags.example.com",
  environment: "production",
  waymark: window.waymark,
  session: async () => {
    const response = await fetch("/api/flag-session", { cache: "no-store", redirect: "error" })
    if (!response.ok) throw new Error("Session unavailable")
    return response.json()
  },
})
browser.adopt("account-42") // after the backend verifies login
await browser.start()
const layout = browser.flag("search-layout", { layout: "list" })
renderSearch(layout.value)
await browser.capture({ event: "search_displayed", rendered: layout.rendered })
```

`flag` returns an empty rendered list with `isDefaulted: true` for a missing key or a type mismatch. For multiple confirmed assignments use `browser.rendered(["one", "two"])`. Keep the returned objects in memory until capture. Copies lose the session association. A disabled collector, missing session or stale render returns `false` without submitting the event. HTTP errors throw `BrowserError`. Browser timing is assigned by the Worker.

Call `browser.reset()` at logout and `browser.adopt(verifiedAccountId)` on account switches. The client discards stale assignments and pending refreshes, including changes signaled by the collector across tabs. `optOut()` stops SDK measurement and clears local collector data. `optIn()` enables collection. Call `start()` again after these changes to get a new session. Flag reads can still work with SDK measurement disabled. When using a standalone client without Waymark, pass `optOut: true` to begin with capture disabled and persist consent in your application. Read-only sessions and opted-out SDK reads skip optional evaluation history even with 100% sampling. A browser cannot increase the permissions granted by the server.

For backend capture, call `await client.setConsent(verifiedAccountId, false)` from the application's verified consent handler. This also suppresses new measurements from existing browser credentials for that ID. The Effect service exposes the same operation. Use `client.evaluate(context, { allowEvents: false })` to suppress history for one remote read. Re-enable server measurement only after a verified opt-in. Apply the decision to each distinct ID in use. See [consent and erasure](../../../docs/privacy.md) for the boundaries.

The browser adds `location.pathname` when `$pathname` is absent, without query or fragment. The Worker supplies `$host` from the scoped origin and `is_internal` from the trusted boolean `context.attributes.is_internal`. Set that attribute on your backend before minting a session. Classify internal traffic on the server for server-originated events too.

### Legacy observations

Map each legacy boolean explicitly. Event properties are useful for comparisons during migration. Only the Worker-validated rendered list can establish an experiment exposure.

```ts
import { observeLegacyFlag } from "@waystone/server"

const mapping = {
  sharing: { true: "control", false: "test" },
  email: { true: "test", false: "control" },
}
const legacy = observeLegacyFlag("sharing", true, mapping)
await client.capture(user, { event: "share_opened", properties: { legacy } })
```

Pass `true` as the fourth argument when a caller-provided default was used. This records `reason: "fallback"` without a variant. Missing boolean mappings produce `"unmapped"`. Named string variants are preserved. The helper is also available in the browser and Effect packages.
