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

Apply consent to all IDs currently used by the application. The browser option alone does not notify your backend. Stop independent collectors and server calls for shared group conversions that carry no individual ID. Withdrawal leaves previously accepted records intact.

## Operational account cleanup

The MVP removes an account from active measurement and targeting. **Historical reports can still include the account.** Waystone leaves committed Iceberg rows and snapshots, independent imports, exports, logs and backups intact. Existing Iceberg queries, cached results and in-progress syncs remain available. [Historical event deletion](historical-erasure.md) is deferred beyond the MVP.

New paired configurations generate a separate random `erasureKey` for each project. For older installations add the same independent key to the project in `PROJECTS` and its entry in `WAYSTONE_BRIDGES`. The ordinary bridge credential cannot perform this operation. Keep both credentials server-side.

1. Verify the canonical account ID and stop collection in the application. A paired project looks up linked IDs in its journal and refuses a linked device ID on its own. Without a journal bridge, the operation covers only the supplied ID locally.
2. As an owner or administrator, send `POST /v1/{environment}/privacy` with `{"op":"erase","id":"verified-account-id","scope":"operational","confirmed":true}`. New requests default to this scope. HTTP 200 means operational cleanup has finished. After a 503, retry the same request. The operation is idempotent.
3. To check progress, send `{"op":"status","id":"verified-account-id"}` to the same route. Both operations return an `erasure` object with `scope`, `requested` and `operational`. Timestamps are Unix seconds. The object is null before a request. Its `operational` timestamp is null while cleanup is pending. For operational requests, `reconciled` stays null and no external confirmation is required or accepted.

Operational cleanup covers the collector profile, links and queued delivery rows, D1 capture receipts, sampled evaluations, audience membership and samples, pending exports, queued Studio entries, person-level enrollments and their numeric observations. Studio removes matching built-in events and facts, configured local lake snapshots and affected local materializations, then clears local query caches. Environment-scoped suppression digests and request timestamps persist to prevent a replay. Retired IDs cannot rejoin an audience when a historical query is frozen for targeting. Group-level aggregate results remain shared. Legacy group facts, arbitrary event properties, old UUID receipts and custom import columns can retain identifiers.

## Requests accepted before upgrade

The [migration](../apps/flags/migrations/0050_operational_erasure.sql) preserves existing requests with `scope: "historical"`. A pending historical request continues to block Iceberg dataset reads and refreshes for its environment. Retry interrupted operational work with the original request. HTTP 202 from `erase` means operational cleanup finished and external work remains.

For these requests, independently verify cleanup of committed rows, older snapshots, imports, exports, derived data, logs, backups and late deliveries. Only then send `{"op":"reconcile","id":"verified-account-id","confirmed":true}` to record operator confirmation. After all historical requests are reconciled, rebuild from sanitized snapshots. Waystone cannot perform physical Iceberg deletion or certify external systems.

The [paired Worker checks](../scripts/privacy.test.mjs) cover interrupted cleanup and replay. The [Studio checks](../apps/flags/test/studio.test.ts) exercise reports, syncs, audience membership and legacy reconciliation against a simulated Iceberg backend.
