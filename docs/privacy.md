# Identity, consent and erasure

## Sign-in and disputes

Submit a trusted server `identify` with an anonymous ID only after verifying both IDs. A successful SDK receipt confirms acceptance into D1. For a connected environment the journal must separately accept the relationship before projected traits become eligible. The next Studio projection resolves earlier events for that device to the account. A lake identity sync can also supply links established through the collector. Historical experiment facts retain their original randomization units. Keep a consistent study unit across sign-in if the experiment spans that transition.

A refused link leaves the earlier traits and relationship intact. Inspect stopped rows under **Lake delivery**. Correct an independently verified trait with a new account-only `identify` and a new UUID. Never retry a disputed link with a guessed account ID. If upgrading a pilot with earlier unresolved conflicts, inspect existing audience projections and issue a verified correction for each affected account.

## Withdrawal

Call `browser.optOut()` to invalidate cached decisions and block SDK measurement. Call `browser.start()` for essential reads. The SDK requests no sampled history. A session minted with `allowEvents: false` also skips history even when a caller asks for recording.

Use a verified backend consent handler for durable suppression across active sessions.

```ts
await client.setConsent(accountId, false)
const essential = await client.evaluate({ id: accountId }, { allowEvents: false })
```

The SDK and Effect service use `POST /v1/{environment}/consent` with the server credential. D1 checks the environment-scoped subject digest when writing. A blocked account receives decisions with no new diagnostic history. Capture returns 403 and manual exposures and outcomes return `recorded: false`. A verified opt-in can call `setConsent(id, true)`. A retired ID cannot opt back in.

On a paired deployment, `setConsent` also sends the decision to the direct collector using the independent `erasureKey`. The journal rejects new direct batches containing a blocked ID or a device linked to a blocked account with HTTP 422. D1 revisions prevent a delayed delivery from overwriting a newer decision. If the journal is unavailable, the D1 change stands and the request returns 503. Retry the latest verified decision before relying on direct ingestion.

Apply consent to all IDs currently used by the application. The browser option alone does not notify your backend. Stop independent collectors and server calls for shared group conversions that carry no individual ID. Withdrawal leaves previously accepted records intact. For deletion use the procedure below.

## Erase a verified account

The current endpoint clears operational data. [Historical event deletion](historical-erasure.md) is in MVP scope. The Iceberg writer has only been tested on synthetic local tables and is not connected to this endpoint.

New paired configurations generate a separate random `erasureKey` for each project. For older installations add the same independent key to the project in `PROJECTS` and its entry in `WAYSTONE_BRIDGES`. The ordinary bridge credential cannot perform this operation. Keep both credentials server-side.

1. Verify the canonical account ID. Stop collection in the application, identify upstream and external copies and record the verified IDs needed for external deletion in your protected case-management system.
2. As an owner or administrator, send `POST /v1/{environment}/privacy` with `{"op":"erase","id":"verified-account-id","confirmed":true}`. A paired project enumerates linked IDs in its journal, suppresses future ingestion and clears operational data. A linked device alone is refused. A project without a journal bridge can only erase the supplied distinct ID locally.
3. Read `{"op":"status","id":"verified-account-id"}` on the same route. The response records Unix seconds for `requested`, `operational` and `reconciled`. An uncompleted step is null. Retry the same erase request after a 503. Journal links remain available until local cleanup succeeds. Deleting the same account again is idempotent.
4. HTTP 202 means operational deletion succeeded and external work remains. Purge committed Iceberg rows and older snapshots, independent imports and upstream exports, derived datasets, direct copies, logs and backups under the applicable retention policy. Check late deliveries and refresh or remove affected dashboards and cached application reports. Confirm that a fresh lake query and a replay cannot restore removed records.
5. Only after independently verifying cleanup, record operator confirmation with `{"op":"reconcile","id":"verified-account-id","confirmed":true}`. This records an audit entry. It does not run an Iceberg deletion or certify external systems.

Operational cleanup covers the collector profile, links and queued delivery rows, D1 capture receipts, sampled evaluations, audience membership and samples, pending exports, queued Studio entries, person-level enrollments and their numeric observations. Studio removes matching built-in events and facts, configured local lake snapshots and affected local materializations, then clears query caches. Environment-scoped suppression digests and request timestamps persist to prevent a replay. Group-level aggregate results remain shared. Check legacy group facts, arbitrary event properties, old UUID receipts and custom import columns independently. Large queues can require retries while the journal drains. Do not mark a request reconciled until every external dependency is accounted for.

When the optional dataset pipeline is configured, erasure clears active heads, pending pages and cached Iceberg results for the environment. New Iceberg reads and refreshes stay blocked until all pending erasures have been reconciled. Verify physical cleanup directly against the catalog, then rebuild from sanitized full snapshots.

The [paired Worker checks](../scripts/privacy.test.mjs) exercise these paths with synthetic records, an interrupted deletion and a simulated stream sink.
