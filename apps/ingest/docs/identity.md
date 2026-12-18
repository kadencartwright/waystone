# Identity and delivery contract

The unit of isolation is a stable project ID. Rotating a write key keeps the same people. Reusing a project ID for a different customer would mix the two histories. Project IDs use 1–48 lowercase letters, digits or hyphens and start with a letter.

## Where identity lives

| Store                                                       | Holds                                                             | Read by                                                  |
| ----------------------------------------------------------- | ----------------------------------------------------------------- | -------------------------------------------------------- |
| `Profile` object, one per distinct ID that ever sent traits | The current traits of that ID                                     | Capture, to see whether a value differs                  |
| `profiles` in D1, one row per `Profile` object              | A copy of those traits, keyed by the object's hashed ID           | Flag evaluation, from the nearest replica                |
| `waymark.identity_facts`                                    | One row per claimed link and per real trait change                | The fold                                                 |
| `waymark.identities`                                        | The folded result: profiles, links and the decision on every fact | The fold, `identities` and reports asking for traits     |
| `waymark.links`                                             | Device-to-person links alone, without profile trait updates       | Event reports that resolve `person_id` / `user_id`       |
| `Control` object, one per project                           | Opt-outs, erased IDs and the fold's progress                      | Capture, at most once a minute per isolate, and the fold |

An event passes through no shared object. Capture sends rows to the streams and calls only the objects of users whose events carry traits, once per user per request.

## Links

1. A new distinct ID represents itself. Neither a shared device ID nor a matching email, session, IP address or profile property links two people.
2. A trusted `$identify` claims the supplied anonymous ID for the account in `distinct_id`. A trusted `$create_alias` claims `properties.alias` for the same target. Capture stores the claim as a fact and does not judge it.
3. The fold runs hourly and decides each fact in the order it was received. An identified person cannot be absorbed by another. An alias cannot be taken from another root. A consumed ID cannot become a new account through `$identify`. The losing fact gets a decision row with status `conflict` or `link_limit`, and the link stays as it was.
4. Until the fold has seen an ID, reports treat it as its own person. A login therefore joins its earlier anonymous events within about an hour. Nothing is rewritten when it does: readers resolve people when they query.

A person can have 512 linked IDs. Use separate ID namespaces for accounts and devices, and reset the client at logout.

## Traits

An event changes a profile only when a value differs from the stored one. Most SDKs repeat the same traits on every event, and those repeats write nothing. Page and device keys such as `$current_url` or `$browser` never cause a write on their own. They are stored along with the next real change. The list is the one PostHog's person writer uses. `$identify`, `$create_alias` and `$set` events write any difference, those keys included.

The first accepted `$set_once` initializes a missing key, including to JSON null. Explicit `$set` and `$unset` compare event time per key. An unset leaves a marker that blocks older changes. Within one event the order is set-once, set, unset. Updates replace a whole key, including nested values. A profile can hold 128 KiB including its clocks and markers. Past that the event is kept, the change is refused, and the response says `profile_limit` on the v1 route or HTTP 413 on the internal route.

The object stores the change before the stream accepts it and keeps reporting it until the stream has. A failed request loses nothing: the retry, or that user's next event with traits, sends it again. Copies share a fact ID and the fold drops them.

The object also copies the traits to D1 before capture answers, and waits up to two seconds for it. A copy that fails or takes longer is retried by an alarm until it succeeds. Each copy carries a version, so a late one never replaces a newer one. Erasure removes both and fails, to be retried, if D1 does not answer.

Traits belong to the ID that sent them. If a sign-in claims somebody else's device, the claim loses and the account's own traits still apply. When a link is accepted, the fold merges the two sets of traits in Iceberg. The objects stay separate, so flag evaluation for an account sees the traits sent under that account ID.

## Server-authorized identity

Set `requireSignedIdentity` to true and provide an independent, random `adminKey`. Only an authenticated backend should construct the identity event. Derive the account ID from the authenticated session. Bind the anonymous ID to that session before login and validate it on the server. Never sign an arbitrary request supplied by a client. Unsigned ordinary events can still be submitted with the public key. They cannot change traits or claim links. Event claims must never authorize access to application data.

Here is a Node example for an application backend. Keep the event UUID stable on retries. Use the exact bytes on the wire, including any compression. Signatures expire after five minutes of clock skew.

```js
import { createHmac, randomUUID } from "node:crypto";
const body = JSON.stringify({
  event: "$identify",
  distinct_id: verifiedAccountId,
  uuid: randomUUID(),
  timestamp: new Date().toISOString(),
  properties: { $anon_distinct_id: verifiedDeviceId },
});
const sent = String(Date.now());
const mac = createHmac("sha256", adminKey)
  .update(`waymark-v1\n${projectId}\n${sent}\n`)
  .update(body)
  .digest("hex");
const response = await fetch(new URL("/batch/", collector), {
  method: "POST",
  redirect: "error",
  body,
  headers: {
    "Content-Type": "application/json",
    "X-Project-Key": writeKey,
    "X-Waymark-Timestamp": sent,
    "X-Waymark-Signature": mac,
  },
});
if (!response.ok) throw Error("Identity claim was not accepted");
```

If using an existing PostHog SDK, route identity and trait mutations through that backend. For the bundled client call `waymark.adopt(verifiedAccountId)` after confirmation. Unsigned projects allow browser identification directly. Anyone with their public write key can submit profile mutations. Origin restrictions help with browsers only. Use Cloudflare rate limits on public collector routes before rollout.

## Delivery and recovery

A successful response means the private streams accepted every row in the request. Ingestion keeps no receipts and looks nothing up per event, so a retried request stores its events again. Readers keep the first copy per source and UUID. Keep UUIDs stable across retries. A reused UUID with different content also resolves to whichever copy was received first.

If a stream refuses a request, the client gets HTTP 503 and retries. There is no server-side queue for public captures. Captures through the flags Worker wait in its D1 outbox. A successful stream send does not guarantee a visible row. Monitor Basin schema drops and sink health separately.

The fold reads facts and its own earlier output through Basin SQL. It never starts a run before the rows of the previous one are visible. If they are still missing after an hour it logs `fold_rows_missing` and sends them again. It takes up to 1,000 facts at a time and continues every six minutes while more are waiting. A fact that reaches Iceberg more than seven days after it was received is never folded. Without `BASIN_SQL_TOKEN` the fold does not run and account erasure returns 503.

A second hourly job lists events that were stored more than once in `waymark.repeats`, so that [reports](query.md#repeated-events) need not compare every event with every other. It leaves the last 15 minutes alone, because those rows may not be visible yet. It waits for its rows to be visible before it marks a time as complete, and logs `repeats_missing` if that takes over an hour. If the job stops, reports stay right and get slower.

Use these routes with `Authorization: Bearer <adminKey>` from a trusted system. Admin responses disable caching and cross-origin access.

| Method and path       | Behavior                                                                                                                                                        |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/status`   | Counts of opted-out and erased IDs, rows waiting to be sent, the run in progress, the last identity version and the time up to which repeated events are listed |
| `POST /admin/resolve` | Send `X-Waymark-Distinct-Id` with an opaque ASCII ID to read its current account and folded traits from Iceberg                                                 |
| `POST /admin/fold`    | Run the fold now instead of waiting for the hour                                                                                                                |
| `POST /admin/repeats` | Look for repeated events now instead of waiting for the hour                                                                                                    |
