# Audiences and release previews

Use **Audiences** to identify a group of users, add it to a draft as a segment, and compare the draft with the live release. Only owners and environment admins can import IDs, define an audience, freeze membership or run a preview. Authenticated team members can read aggregate counts through the API. All operations use the current environment. Creating an audience has no effect on published targeting until you publish a rule that references its version.

## From behavior to a release

1. Select **New audience**, choose **Rolling event count**, and create `readers` with three `article_opened` events in 168 hours.
2. Send events through the authenticated server SDK. Browser captures and public ingestion never contribute to membership. Every qualifying event needs a distinct UUID. Reuse the original UUID for retries.
3. Refresh **Audiences**. Select **Add segment** on `readers@1` to target current readers in an ordinary rollout. For an experiment, select **Freeze** first and add the resulting snapshot, such as `readers@2`. Choose a lifetime long enough to cover the proposed test.
4. In the flag editor, select the new segment under **Targeting**. Check **Release preview** and follow the normal release review process.

A **Static user list** accepts one opaque account ID per line. Duplicate IDs count once. Static and frozen versions never follow a later import or source change. Freezing copies current live membership into a new version with its own lifetime. An empty snapshot stays empty. A rolling audience starts with captures whose occurrence time is at or after creation. It never silently replays history. Each new qualifying event extends membership until the Nth most recent qualifying event leaves the window. Out-of-order captures use their original event times.

## Targeting and identity

The projection is keyed by an environment-scoped HMAC of `context.id`. An anonymous visitor and a later account remain separate subjects here. Use the verified, stable account ID for captures and evaluation. The analytics reader can resolve earlier anonymous history independently. User-level audiences cannot determine eligibility for a group experiment.

The Worker replaces incoming `attributes.audiences` with active version references. Use a positive predicate such as `{"path":"attributes.audiences","op":"contains","value":"readers@2"}`. The release validator checks references through nested segments and flag prerequisites. It rejects missing or expired versions, negated audience conditions, matching an audience-dependent prerequisite's fallback, and rolling versions in experiments. At expiry membership stops matching even before storage cleanup. Include safe fallback behavior. Publishing or approving a draft with an expired reference requires updating or removing it.

Traits sent by your server with `$set`, `$set_once` or `$unset` are stored per user and can be targeted by any name, for example `attributes.plan`. Each user has their own Durable Object, which decides what changed and copies the result to D1. Evaluation reads that copy once when the release asks about a trait the request did not include, and an attribute in the request always wins over the stored one. A release that asks about no traits makes no such read. `client.context()` returns only the traits the current release asks about. Values over 4 KiB in total are left out of an evaluation.

Attributes in a request context describe that request and are never stored. Send `$set` to store a trait. Traits have no expiry. Per-key event times protect against late overwrites, and browser events cannot set traits. On a bridged project ingestion stores them when it accepts the event, normally within a minute of capture. Until then targeting uses the previous values. An environment without a bridge stores them immediately. If a sign-in claims a device that belongs to someone else, the account's own traits still apply and the [hourly fold](../../ingest/docs/identity.md#links) refuses the link. Verify account ownership before sending mutations, and keep authorization decisions in your application.

### Replicas

Remote evaluation, browser flag checks and `context` read releases, memberships and traits from the nearest D1 [read replica](https://developers.cloudflare.com/d1/best-practices/read-replication/). In a live test every region saw a change within 0.1 seconds, but Cloudflare promises no limit. Pass `fresh: true` to `evaluate` or `context` to read the primary, for example right after a capture that changes the answer. Captures and exposures always check a claimed assignment against the primary.

If D1 is unavailable or overloaded, capture still succeeds and the user's object retries the copy until it lands. Flag checks use the previous traits until then. One database took about 380 new or 480 changed 1.8 KB profiles a second comfortably in that test, and refused writes when pushed much harder. **Feed a bulk import in slowly**, at no more than 200 users a second.

The first D1 query of a request costs about 45 ms in most regions, however small it is. A remote evaluation makes at most one such round trip: it reads the release and the person at the same time when it has no recent release. It reads memberships only if a flag or segment targets an audience, and traits only if one targets a trait the request does not bring. With a recent release and flags that need neither, it reads nothing.

Questions across users, such as how many people are on a plan, belong in Iceberg.

The server SDK can fetch the projection once for local evaluation.

```ts
const subject = { id: verifiedAccountId }
await client.identify(subject, { set: { plan: "pro" } })
await client.capture(subject, { event: "article_opened", uuid: stableEventId })
await client.refresh()
// The capture above may have changed a membership, so skip the replica.
const context = await client.context(subject, undefined, true)
const result = client.local(context)
```

The local evaluator performs no I/O. Fetch fresh context on the next request and after a relevant capture, identity change or membership expiry. Stored local contexts cannot detect expiry themselves. Remote evaluation reads the nearest projections, and exposure validation rechecks eligibility on the primary.

## Management API

Use an authenticated team credential at `/v1/{environment}/audiences`. GET returns `audiences`, the 256 most recent versions with active member counts and readiness, plus `sampleSize`. POST accepts a JSON body of up to 512 KiB. Each create returns HTTP 201 with the new `ref` and `version`. If a response is lost, inspect the list before submitting another create.

```json
{ "op": "create", "kind": "static", "key": "beta", "members": ["account-42", "account-73"], "ttlDays": 60 }
```

```json
{
  "op": "create",
  "kind": "rolling",
  "key": "readers",
  "event": "article_opened",
  "minCount": 3,
  "windowHours": 168
}
```

```json
{ "op": "create", "kind": "frozen", "key": "readers", "source": "readers@1", "ttlDays": 90 }
```

Keys begin with a lowercase letter and may contain lowercase letters, digits, underscores and hyphens, up to 48 characters. Lifetime is 1–365 days, default 90. Static imports support up to 1,000 IDs of at most 256 characters. Rolling definitions support a threshold of 1–1,000 events over 1–2,160 hours and accept both browser and server captures by default. Add optional `"source": "server"` (or `"browser"`) on a rolling audience when your application wants to restrict membership updates to one provenance. They match the exact event name. Catalog property filters apply to experiment measurements separately.

## Preview and planning

Consistently opt in a representative set of consenting subjects on the server. Include the exposure and outcome events for each sampled user. Add `sample: true` to each relevant SDK capture. The default is off. Capture sampling is separate from optional remote flag evaluation history. Skipping observed failures or nonsuccesses can bias the preview.

Compare a draft by posting `{ op: "preview", config: draft, audience: "readers@2", limit: 100, experiment: "layout-test" }`. The audience and experiment filters are optional. Add `rates: { saved: { control: 0.2, treatment: 0.25 } }` to plan traffic, providing one entry per metric. API binary rates are fractions. The console uses percentages. The default power is 80%. Omitting a control assumption uses the available historical mean.

- **Impact** uses one latest opted-in context per user from the last seven days, in stable pseudorandom subject order. The limit is 1–1,000 users, default 100, and at most 100,000 flag and context pairs. Comparisons use current membership, projected profiles and allowed context fields. Rules needing omitted attributes can give different results in production. The response contains aggregate counts only.
- **Historical estimates** use currently eligible sampled users whose first matching sampled exposure event in the lookback has a fully elapsed outcome window and grace period. Repeated business IDs count once. Numeric bounds apply to each user's final aggregate, and missing outcomes contribute zero. This is an observational baseline for planning. It does not establish a treatment effect or write enrollments.
- **Coverage** includes only sampled server observations. Group experiments, manual metrics, browser-only rules, unsupported property mappings, windows plus grace of seven days or longer, more than 5,000 matching observation rows, or no mature users return `baselines: null`. Supply manual assumptions in those cases. Rules accepting either source see only the server subset. The day estimate divides required traffic by the observed eligible count over the usable lookback, then adds the window and grace. A partial week or low sampling rate can inflate that estimate.
- **Property scope** for historical filters includes `plan`, `country`, `locale`, `platform`, `appVersion`, `deviceType`, `tier`, `staff`, `currency`, `product`, `status`, `surface`, `type`, `success`, `enabled` and `outcome`. Numeric fields are `value`, `amount`, `amount_cents`, `amountCents`, `price`, `revenue`, `duration_ms` and `latency_ms`. Business IDs use `order_id`, `transaction_id`, `invoice_id` or their camelCase forms.

Membership and business IDs use separate keyed hashes. Sampled contexts preserve the assignment ID and group IDs under environment-bound AES-GCM encryption for exact bucketing. Contexts larger than 8 KiB after trimming are skipped. Preview event rows retain event name, occurrence time, approved numeric values and keyed hashes of supported filters and business IDs. Keep identifiers and sensitive data out of names and traits. Sampling stops for subsequent captures when you omit the option. Existing observations expire after seven days. This retention applies only to the preview projection. The analytics pipeline, receipt store and experiment records have independent lifetimes.

The scheduled job deletes up to 1,000 expired records per projection table per run. Version metadata remains reserved so a release reference can never be reassigned. Monitor D1 growth, especially with frequent rolling events, long windows and large opt-in samples. Budget for these writes separately. Maintain a stable `UNIT_SECRET`. Changing it breaks lookup and makes existing encrypted samples unreadable.
