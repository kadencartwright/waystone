# Identity and delivery contract

The unit of isolation is a stable project ID. Each project has a SQLite Durable Object keyed by that ID. Rotating a write key keeps the same state. Reusing a project ID for a different customer would mix the two histories.

## Capture order and identity

1. A new distinct ID represents itself. Anonymous events can arrive before or after login. Neither a shared device ID nor a matching email, session, IP address or profile property links two people.
2. A trusted `$identify` attaches the supplied anonymous ID to the account in `distinct_id`. A trusted `$create_alias` attaches `properties.alias` to that same target. The journal rewrites existing member links directly to the new root and emits one link per moved ID. A second device can join that root. Retrying an existing link is safe.
3. An already identified person cannot be absorbed by another person. An alias cannot be taken from another root. A consumed ID cannot become a new account through `$identify`. A disputed operation preserves the event, refuses the entire profile mutation and reports a conflict. Inspect `identity_status` for `conflict` or `link_limit`. Use separate ID namespaces for accounts and devices. Reset the client at logout.
4. The first accepted `$set_once` initializes a missing key, including to JSON null. If two profiles independently initialize the same key, the first accepted initialization wins. Explicit `$set` and `$unset` compare event time and break ties by ingestion version. An unset records a tombstone that blocks older changes. A newer set-once can initialize the removed key. Within one event the order is set-once, set, unset. Updates replace a whole key, including nested values.
5. An ordinary event marked identified can promote its profile in unsigned mode. Server events should explicitly identify an account or set `$is_identified` to true. A normal event with profile processing off still resolves existing links. Group keys and feature properties remain event data. There is no independent group profile store or forced account merge.

The profile limit is 128 KiB including per-key clocks and tombstones. A person can have 512 linked IDs. A batch whose expanded output exceeds 3.5 MB rolls back with HTTP 413. Split the batch and trim an oversized individual profile. Time and trusted event data matter. Do not let arbitrary clients set sensitive account attributes.

## Server-authorized identity

Set `requireSignedIdentity` to true and provide an independent, random `adminKey`. Only an authenticated backend should construct the identity event. Derive the account ID from the authenticated session. Bind the anonymous ID to that session before login and validate it on the server. Never sign an arbitrary request supplied by a client. Unsigned ordinary events can still be submitted with the public key and resolved against existing links. They cannot promote profiles or edit their properties. Event claims must never authorize access to application data.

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
if (!response.ok || (await response.json()).conflicts)
  throw Error("Identity link failed");
```

If using an existing PostHog SDK, route identity and trait mutations through that backend. For the bundled client call `waymark.adopt(verifiedAccountId)` after confirmation. Unsigned projects allow browser identification directly. Anyone with their public write key can submit profile mutations. Origin restrictions help with browsers only. Use Cloudflare rate limits on public collector routes before rollout.

## Delivery and recovery

The journal commits UUID receipts, profile mutations and outgoing records together. It acknowledges the request after this durable write. Receipts cover the current UTC date and the previous three UTC dates, between 72 and 96 hours. Identity conflicts repeat their warnings across retries. Reusing an ID past the receipt window can apply a mutation again. Generated UUIDs cannot identify client retries. For historical backfill, send stable IDs, use historical mode and checkpoint the source independently.

A Durable Object alarm sends identity rows first and event rows second. A failure leaves the batch in SQLite for exponential backoff, capped at five minutes. A watchdog covers interruption. A lost response can result in a duplicate physical row or a second copy of a previously successful identity send. Both carry the original project, UUID and version. [Resolved SQL](query.md) picks a single logical event and follows newer identity links. Commit order between Iceberg tables is independent. A successful stream send does not guarantee a visible row. Monitor Basin schema drops and sink health separately.

Use these routes with `Authorization: Bearer <adminKey>` from a trusted system. Admin responses disable caching and cross-origin access.

| Method and path       | Behavior                                                                                                                                                         |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/status`   | Pending batches, oldest pending receipt time in ms, last stream checkpoint, database size, next alarm and failures since this instance started or last succeeded |
| `POST /admin/resolve` | Send `X-Waymark-Distinct-Id` with an opaque ASCII ID to read the current account and traits                                                                      |
| `POST /admin/retry`   | Schedule another drain after fixing a binding or sink issue. Only unsent journal batches can be retried                                                          |

Use [Durable Object limits](https://developers.cloudflare.com/durable-objects/reference/faq/) to plan capacity. An individual object has a soft throughput limit of 1,000 requests per second and 10 GB of SQLite storage on Workers Paid. Batch before increasing concurrency. The journal applies backpressure at 9 GB with HTTP 503. An unbounded outage can fill storage. Monitor backlog age and storage well before the threshold. Stored people and links persist after receipt expiry. If persistent profiles alone approach the limit, plan an identity partitioning migration before expanding that project. Do not randomly shard a project's events across independent identity graphs.
