# From a product event to a release decision

The [sharing pilot](../packages/core/examples/share.json) is a complete release configuration. It targets `attributes.plan = member_plus`. The local demo narrows the eligible population to a frozen list of listeners. The application controls access to the underlying feature in both cases.

## A reusable event definition

Define **Event catalog** entries in a draft, then open **Map events** on the experiment. Review and publish the configuration. One definition selects an event name, an allowed producer (`server`, `browser` or `either`) and optional equality filters on top-level properties. Every filter must match, including its JSON type. Missing and explicit null differ. A numeric rule supplies `valueProperty` and optionally `idProperty` for deduplication.

```json
{
  "link-created-v1": {
    "event": "Episode Access Link Creation Resolved",
    "source": "either",
    "where": { "outcome": "created" }
  }
}
```

An experiment’s `measurement.exposure` points to a definition. `measurement.outcomes` maps every primary, guardrail and secondary metric key to a definition. Exposure and outcome names must differ. All declared guardrails affect the release decision. A declared `secondary` array records other outcomes for context. Use the lake for exploratory metrics. Publishing locks the referenced definitions, assignment, target population rules and transitive dependencies by experiment ID. Choose a new ID for a design change. Unreferenced definitions can evolve independently.

## Optional activation

Under **Event catalog → Map events**, select a separate **Activation** event when the eligible surface appears after a rendered assignment. For example, an experiment may expose a user on the homepage but start its purchase window when the user opens a checkout screen. The activation, exposure and outcome events must have distinct names. Use a trigger that the experiment cannot itself influence. Comparing only people who take a treatment-dependent action can bias both arms.

With `measurement.activation`, the first exposure starts a `windowHours` activation period. The first matching event **accepted** within this period starts a new outcome window of the same length. The server checks occurrence time and delivery grace for each window. An outcome arriving before activation is retained for analytics only. A later activation cannot move the clock. Group trials preserve the original enrolled group. Use the `$activation` reserved outcome fact to reconcile the first accepted activation with exported evidence.

The D1 report includes `report.activations` by variant. `exposed` equals `activated + waiting + expired`. Only activated units with complete outcome windows enter the metric and allocation denominators. Pending counts include users still waiting for a trigger and activated users with open outcome windows. Expired users contribute to neither. Verify activation rates on both arms before acting. Historical preview does not estimate a baseline for this two-stage design. Supply assumptions for activated units manually.

## Exactly what counts

1. Evaluate with the server SDK or an origin-bound browser session. Keep the result for the specific render. On a confirmed view, send an event with `renderedFlags(result, [key])`. Each item contains key, served variant and release version. A matching control counts. A prefetch, disabled rule, code default or missing group does not.
2. The flags Worker recomputes the assignment using the latest published configuration and the trusted context. A render from an earlier release can count if both releases enable the same locked experiment on the same flag and the current assignment still matches the rendered variant. This lets an open page survive unrelated releases. Flags without an experiment must match the current release. A mismatch leaves the product event in analytics with a diagnostic warning and no enrollment for that key. A concurrent release change during the D1 transaction returns HTTP 409. Retry with the original event identity. The Worker can verify eligibility and consistency. Only the application can observe what actually appeared on screen.
3. Unless activation is configured, the first accepted exposure of a unit opens a half-open window `[first_ms, first_ms + windowHours)`. A server capture may supply an integer UTC epoch timestamp in milliseconds up to the current time. An exposure more than five minutes old cannot start a study. Browser timing uses receipt time. Later rendered views never reset the clock.
4. A later event needs the correct actor or group, event name and properties. A single capture may qualify for several studies. The Worker checks the original metric definitions even after the experiment is paused or removed. Keep the original group in the trusted context. Any member of that enrolled group can contribute. A later account link in analytics leaves enrollment immutable.
5. A trusted outcome must occur within the window and reach D1 before its end plus `latenessMinutes` (0–1,440, default zero). Maturity uses the same deadline. An outcome received before its enrollment exists is retained for analytics only. There is no retroactive credit, including on retries. This ordering rule can explain differences from an event-time replay.
6. Binary metrics count each enrolled unit at most once per metric. Numeric events deduplicate by the declared business ID or the source-scoped event ID, within study, unit and metric. A supplied business ID must be a nonblank string of at most 256 characters. A value must be a finite number within ±10¹². The report computes the sum or average per unit, applies bounds and includes zero for units with no accepted measurements.

Manual experiments still use the [explicit endpoints](../apps/flags/docs/api.md) and their original D1 clock. An event-mapped experiment refuses manual enrollments and outcomes. Consult [statistics](../apps/flags/docs/statistics.md) for inference and [proposals](proposals.md) for review, approval and publication.

## Trust and APIs

Use JSON and a Bearer credential on `/v1/{environment}/`. The [SDK guide](../apps/flags/docs/sdks.md) covers TypeScript, Effect, .NET, browser sessions and opt-out. Keep public routing keys, signed identity credentials, server SDK keys, bridge secrets and team permissions separate.

| Request | Credential | Behavior |
| --- | --- | --- |
| `POST context` | Server SDK | Enrich `{context}` with the stored traits the current release asks about and with current memberships for local evaluation. Refresh when state changes. Reads the nearest [replica](../apps/flags/docs/audiences.md#replicas) unless the body has `fresh: true`. |
| `POST capture` | Server SDK | Up to 64 KiB. Send `{context, uuid, event, properties?, timestamp?, rendered?, sample?}`. Identity and audience mutations use the trusted server path. |
| `POST browser/capture` | Browser session | Up to 4 KiB. Requires `allowEvents` and exact origin. Context and flag scope come from the session. Cannot send identity mutations or opt into preview sampling. |
| `GET activity` | Team | Top 50 event and source pairs from the most recent 5,000 product receipts in 72 hours. Each accepted enrollment or outcome contributes one attribution. |
| `POST journey` | Admin or owner | Send `{id}`. Returns at most 100 recent receipts for that distinct ID, including served decisions, warnings and accepted measurements. Excludes event properties and raw IDs. |
| `GET exports` | Admin or owner | Inspect connection status, queue size, stopped rows and oldest pending time per lane. |
| `POST exports` | Admin or owner | `{"op":"flush"}` sends ready rows. `{"op":"retry"}` makes failed rows eligible again and drains. |

A successful capture returns `{uuid, duplicate, enrolled, credited, warnings}`. The receipt key is environment, authenticated producer and event UUID. Keep the same body on retry. Identical retries have empty credit lists and `duplicate: true`. Conflicting reuse returns 409. The scheduled job removes receipts older than 72 hours in bounded batches. Keep a permanent business ID for numeric measurements that may be retried beyond that period.

The Worker reserves properties beginning with `$waystone_`. Accepted integrated rows can include `$waystone_flags`, `$waystone_version` and experiment-scoped `$waystone_units` for group studies. The version is the served release. If verified flags came from multiple releases, `$waystone_versions` gives the served release per flag and `$waystone_version` gives the validation release. Exposure and outcome facts retain the served release. The exposure detail also records `validatedVersion`. Public analytics can contain arbitrary user properties. Check collector-assigned provenance when reading. Browser actions remain claims from the client. Use server-only outcomes for trusted purchases, entitlements and financial measurements.

## Delivery boundaries

D1 commits the receipt, enrollment or outcome, audience projection and export records together. Publishing a release writes its version marker in the same transaction. Product rows and facts have separate delivery queues. A received event can be visible in D1 before either lake table. A stream acknowledgement precedes the Iceberg commit. Use the [bridge SQL](../apps/flags/src/worker/productSql.ts) to reconcile after table commits. Use the D1 report for the official decision.

The [shadow reader](shadow.md) reconstructs historical counts without running a second assignment engine. Use original provider decisions for ongoing legacy experiments. A fresh allocation hash can change the variant for a particular person. Compare exclusions, exposure timing, event sources, late arrivals and per-arm counts before comparing statistical methods.
