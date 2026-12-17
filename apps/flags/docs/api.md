# Waystone flags HTTP API

See the [measurement API](../../../docs/measurement.md) for product capture, enriched context, recent activity and export operations. [Audience management](audiences.md) covers versioned targeting and previews. The [proposal API](../../../docs/proposals.md) connects study results to independent release review.

Use the same Worker origin as the console. Every authenticated route starts with `/v1/{environment}/`. An environment starts with a lowercase ASCII letter followed by up to 47 lowercase letters, digits or hyphens. New environments read as version zero with empty flags and segments until first publication. All writes accept `Content-Type: application/json`.

Send `Authorization: Bearer <token>`. The owner credential spans environments. Named team tokens, server SDK keys and short-lived browser sessions are scoped to one environment. The Worker accepts CORS requests only on browser routes. Health check `GET /health` returns `{"ok":true}` without checking storage. Browser preflights use unauthenticated OPTIONS.

See [governance](governance.md) for the role matrix and endpoints for session, members, policy, reviews and audit. Use individual team tokens for operations. Only the owner and environment admins can obtain the environment SDK key, publish directly or manage webhooks. When approval is required, every release must go through a separate reviewer.

## Management

| Method | Path after environment | Result |
| --- | --- | --- |
| GET | `config` | `{ version, config }` from the latest committed release |
| PUT | `config` | Publish `{ version, config, message }` and return the new `{ version, config }` |
| GET | `history` | `{ history: [{ version, createdAt, message, publisher?, author?, reviewId? }] }` for the newest 100 releases |
| GET | `history/7` | Read the immutable version 7, including versions outside the last 100 |
| GET | `key` | `{ key }` for a trusted application in this environment |
| GET | `experiments/search-layout-v1` | `{ experiment, pending, report }` for this ID even after the flag is removed |
| POST | `privacy` | [Operational account cleanup and status](../../../docs/privacy.md) for an owner or administrator. Operator reconciliation applies only to pre-upgrade historical requests. |
| GET | `analytics` | Summarize the last seven UTC days of retained decisions |
| POST | `analytics` | Filter with `{ days?, key?, subjectId? }` for 1–90 days. Returns totals, breakdown and timeline. Only admins and owners may filter by subject or see recent individual decisions. |
| GET | `hooks` | HTTPS allowlist, endpoint and latest 30 deliveries |
| PUT | `hooks` | Set or rotate with `{ url }`. An empty URL disables. The new signing secret appears once. |
| PUT | `hooks/7` | Requeue a failed delivery for release 7 with `{ "retry": true }` |

Pass the version **observed before editing** on publication. Include a 1–256 character message and the complete configuration. The Worker validates the [schema and dependency graph](targeting.md) before submitting the release and any new experiment designs in a single D1 batch. The primary key prevents concurrent writers from publishing the same next version. A stale writer gets HTTP 409. Fetch the latest release and merge deliberately. For rollback, fetch the desired historical version and publish its config with the current version number and a new message.

Publication freezes the experiment design, including every transitively referenced prerequisite flag and segment. The experiment flag’s description and enabled switch can change. Variant display names and the order of variable declarations are cosmetic. Changes to variant order, keys, types, values or allocation affect the design. Changing a referenced definition requires a new experiment ID or removing that experiment from the release. An unrelated flag can change freely. A pause stops new enrollment. Previously exposed units can still convert within their original window. Do not reuse an exclusion range for a different study while participants in the prior study could be affected.

## Server SDK

| Method | Path after environment | Request and result |
| --- | --- | --- |
| GET | `snapshot` | `{ version, config }` and an ETag. Send `If-None-Match` to receive 304 when unchanged. |
| POST | `consent` | `{ id, allowEvents }` applies a verified app consent decision to this distinct ID. |
| POST | `evaluate` | `{ context, keys?, explain?, fresh?, allowEvents? }` returns `{ version, decisions }` keyed by flag |
| POST | `exposures` | `{ key, context, experiment, variant }` returns `{ recorded: boolean }` |
| POST | `events` | `{ experiment, metric, unit, value?, eventId? }` returns `{ recorded: boolean }` |
| POST | `sessiontoken` | `{ context, origin, keys, ttlSeconds?, allowEvents? }` returns `{ token, expiresAt }` for a browser |

Remote evaluation records sampled decisions only when [history](delivery.md#evaluation-history) is enabled in the published configuration. It never records experiment exposure automatically. Without `keys` it returns every flag. Unknown keys are omitted. Decisions include `variant`, the JSON `value`, a `reason` and optionally `rule`. Eligible experimental decisions carry `experiment` and the raw randomization `unit`. With `explain: true`, `trace` describes the relevant branches and bucket checks. Forward only needed payloads to a client.

Remote evaluation keeps up to 16 completed snapshots in isolate memory. One is used as is for five seconds. After that, the next request still answers from it while the Worker fetches the latest, so nobody waits. A snapshot older than 30 seconds is never used: the request waits for the current one. **Switching off a flag can therefore take up to 30 seconds to reach every isolate**, and about five where there is steady traffic. Publishing evicts the local entry. Set `fresh: true` to bypass this cache for sensitive releases. Browser flag checks always read the current release. Admin reads, SDK snapshot refreshes and exposure validation always read D1. A snapshot revalidation with a matching ETag skips transferring and parsing the configuration. The SDK does no background polling. Its local evaluation throws on missing or expired snapshots. Define a safe fallback in application code for unknown flags or unavailable evaluations. Do not log a fallback as a random assignment.

### Browser routes

Use a [scoped session](delivery.md) from a trusted backend. Send its bearer token, the matching `Origin` and a JSON body up to 4 KiB. The Worker obtains the context from the authenticated session. Individual flags must have `browser: true` and match a rule to appear.

| Method | Path after environment | Request and result |
| --- | --- | --- |
| POST | `browser` | Send `{ allowEvents: false }` to skip history or `{}` for `{ version, decisions, expiresAt }`. Each entry contains `variant`, `value` and optional `variableKeys` and `experiment`. |
| POST | `browser/exposures` | `{ key, variant, experiment }` for the active assignment. Requires `allowEvents`. |
| POST | `browser/events` | `{ key, variant, experiment, metric, value?, eventId? }` for the active assignment. Requires `allowEvents`. |

### Variable reads

Variants with display names include `variantName` in the decision. A successful rule on a [flag with named variables](targeting.md#named-variables-and-audience-splits) also includes `variableKeys`. Its `value` is an object containing exactly those keys. An unmatched or disabled flag still returns its raw fallback payload and omits `variableKeys`. A rule explicitly serving the fallback variant counts as a successful assignment.

```ts
import { variablesFor } from "@waystone/server"

const evaluation = await flags.evaluate(context, { keys: ["checkout-offer"] })
const variables = variablesFor(evaluation)
const trial = variables.variable("trial-days", 0)
const label = variables.variableValue("checkout-label", "Subscribe")
const assigned = variables.allVariables()
```

`variableValue` returns just the value. `variable` also returns `key`, `isDefaulted`, `reason` and, for a matched key, `flagKey`, `variant` and `rule`. The default argument determines the expected type. No conversion occurs. A configured zero, false or empty string is a real value. `allVariables()` contains assigned keys only. Ordinary JSON payloads are never flattened into the variable namespace.

| Reason | Result |
| --- | --- |
| `assigned` | A matching rule served a value of the expected type. |
| `not-served` | The SDK uses the supplied default. The key is unknown, its flag was filtered out or no rule served it. |
| `type-mismatch` | The SDK uses the supplied default because the assignment has a different type. |
| `unavailable` | The SDK uses the supplied default because no fresh local snapshot or evaluation is available. |

The synchronous client methods `flags.variable(context, key, fallback)`, `flags.variableValue(context, key, fallback)` and `flags.allVariables(context)` read the private snapshot after `await flags.refresh()`. With no snapshot or one older than 30 seconds, they return the supplied default or an empty map. They never perform network I/O. For several related values, use one `variablesFor` reader to avoid reevaluating across a ramp or refresh boundary. `flags.local()` retains its explicit freshness error. Remote errors and invalid contexts still propagate. To use code defaults after handling an evaluation error, pass `undefined` to `variablesFor`.

### Example requests

After publishing the sample, use the environment key in `FLAGSTONE_KEY`. Set `ORIGIN` to your Worker URL without a trailing slash. This context is served the compact variant by the sample design. For other contexts, use the actual experiment ID, variant and unit returned by the first call.

```sh
endpoint="$ORIGIN/v1/production"
curl --fail-with-body "$endpoint/evaluate" \
  -H "Authorization: Bearer $FLAGSTONE_KEY" -H 'Content-Type: application/json' \
  -d '{"context":{"id":"visitor-42","attributes":{"country":"CA"}},"keys":["search-layout"]}'

curl --fail-with-body "$endpoint/exposures" \
  -H "Authorization: Bearer $FLAGSTONE_KEY" -H 'Content-Type: application/json' \
  -d '{"key":"search-layout","context":{"id":"visitor-42","attributes":{"country":"CA"}},"experiment":"search-layout-v1","variant":"compact"}'

curl --fail-with-body "$endpoint/events" \
  -H "Authorization: Bearer $FLAGSTONE_KEY" -H 'Content-Type: application/json' \
  -d '{"experiment":"search-layout-v1","metric":"task-completed","unit":"visitor-42"}'
```

### Measurement contract

1. At the same point in the user journey for every arm, record exposure to the variant actually served. The Worker recomputes the assignment and guards against a concurrent release. A stale or mismatched assignment gets 409. Investigate mismatches rather than relabeling what the user saw. Duplicate exposures return `recorded: false` and never reset the clock.
2. Await exposure recording before sending outcomes. Each enrolled unit has one row. A binary event sets its bit exactly once and cannot include a value or event ID. [Numeric metrics](statistics.md) require both a finite value and a stable event ID. Repeat delivery of the same event for a unit and metric is deduplicated. Use distinct IDs for distinct observations. Unknown metrics are rejected. Repeated, late or unexposed events return `recorded: false`. All timestamps use D1 receipt time in whole seconds. The attribution window is inclusive at enrollment and exclusive at the closing instant. No backdating or offline event reordering is supported.
3. Use the group ID for group experiments. Logging the individual ID instead will miss attribution. Group targeting should also use stable group-level eligibility so different members see the same experience.
4. Reports include only units whose entire window has elapsed and count pending units separately. Inspect the [statistical assumptions](statistics.md) before acting. A recommendation never deploys a winner. Publish the chosen variant explicitly as a regular flag after ending the test.

## Errors and limits

Error responses are JSON objects with an `error` string. HTTP 400 indicates invalid input, 401 invalid credentials, 403 insufficient permissions or approval required, 404 an unknown endpoint or record, 409 a release or assignment conflict, 413 an oversized request and 415 an incorrect media type. Release and review submission bodies are limited to 512 KiB, browser requests to 4 KiB and most other JSON bodies to 64 KiB. HTTP 503 indicates unavailable storage or missing server secrets. HTTP 500 indicates an unexpected Worker failure. The SDK surfaces HTTP failures as `FlagstoneError` with `status`. Network and timeout failures propagate separately. The default timeout is three seconds. Retries of the same measurement are safe within the window. If a publish response is lost, inspect history before retrying.
