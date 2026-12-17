# Sending product events

POST to `/i/v0/e/`, `/e/`, `/capture/`, `/batch/` or `/i/v1/analytics/events`. Trailing slashes are optional. Pick one project per request. Send its public write key as `api_key` in the JSON body, `properties.token` on browser events, a bearer token, `X-API-Key` or `X-Project-Key`. Legacy query and form keys also work, but URLs can end up in logs. Different keys within a single request cause the entire request to fail.

Here is an example for a project that permits unsigned profile updates. Use new, stable UUIDs for each new sequence of events.

```sh
curl -i "$COLLECTOR/batch/" \
  -H "Authorization: Bearer $WRITE_KEY" \
  -H 'Content-Type: application/json' \
  --data-binary @- <<'JSON'
{
  "batch": [
    {
      "uuid": "0192780a-ce8a-71d1-87ce-07414128d101",
      "event": "article_opened",
      "distinct_id": "anon-8",
      "properties": {"article_id": "art-17", "$process_person_profile": false}
    },
    {
      "uuid": "0192780a-ce8a-71d1-87ce-07414128d102",
      "event": "$identify",
      "distinct_id": "acct-42",
      "properties": {
        "$anon_distinct_id": "anon-8",
        "$set": {"plan": "pro"},
        "$set_once": {"acquisition": "organic"}
      }
    }
  ]
}
JSON
```

A successful response reports `accepted`, here two. A repeated request reports the same and stores its events again. [Readers](query.md) keep one copy per source and UUID. The earlier anonymous event resolves to `acct-42` after the next hourly fold. A disputed link is decided there too, so a successful response does not prove that the accounts were linked.

## Wire compatibility

- Send UTF-8 JSON as a single event, an array of events, or a `batch` envelope as above. JSON in `text/plain`, legacy URL-encoded `data` forms, base64, gzip, `compression=gzip-js` and HTTP deflate are supported. A raw gzip body is also detected by its magic bytes. LZ64, Brotli and Zstandard are unsupported.
- The [posthog-js test](../tests/web.test.ts) exercises an anonymous capture, identify, authenticated capture and alias through the real SDK with an offline browser environment. The [posthog-node test](../tests/posthog.test.ts) exercises a gzip [Capture v1](https://posthog.com/docs/api/capture-v1) batch and the per-UUID success results. Point SDK analytics requests at this Worker using the project's Waymark write key. Disable unrelated SDK services such as flags, replay and remote config, or keep routing those paths to their existing provider. These tests cover event capture only.
- On legacy routes, a validation error rejects the entire request. Split a malformed batch to isolate the invalid event. On every route, split a batch on HTTP 413, respect `Retry-After` on temporary failures and keep original UUIDs across retries.
- On the v1 route, send a dashed UUID, a timestamp string with timezone, a string `distinct_id` and an event name on each row. Names and distinct IDs are limited to 200 UTF-8 bytes each. Malformed events with valid UUIDs receive individual `drop` results while valid events proceed. A missing or malformed UUID, mixed credentials, or a request-level error rejects the whole request. If a UUID repeats in one request, only its first result counts, even when that first event is invalid. Inspect the results even on HTTP 200.
- Limits are 1 MiB on both incoming and decompressed bytes, 250 events per request, and 128 KiB per event measured as compact UTF-8 JSON. Deep property nesting beyond 32 levels is rejected.
- A successful response means the private streams accepted every row. Rows become queryable after the next file commit, about five minutes. Use the [query contract](query.md) for retry and deduplication behavior.

## Event fields

| Field                         | Interpretation                                                                                                                                                                                                            |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `event`                       | Required nonempty name, up to 200 UTF-16 code units.                                                                                                                                                                      |
| `distinct_id`                 | Required stable ID at the top level or inside properties. Safe integer IDs become decimal strings. Values must agree across supplied fields.                                                                              |
| `uuid`                        | Use a UUID per logical event. On legacy routes, opaque strings up to 128 code units also work. The fallback is `properties.$insert_id`, then a generated UUID. A generated ID cannot deduplicate a client retry.          |
| `timestamp`                   | Prefer ISO 8601 with a timezone. Numeric UNIX time below 100 billion is interpreted as seconds, larger values as milliseconds. Without a timestamp, the Worker uses receipt time minus optional `offset` in milliseconds. |
| `properties`                  | A JSON object. Ordinary values, arrays and nested objects pass through. Top-level `session_id`, `device_id` and `window_id` populate their corresponding dollar-prefixed properties.                                      |
| `$set`, `$set_once`, `$unset` | Profile updates can appear in properties or at event level. Top-level values win within each set operation. Unsets accept a key or a list of keys. The update objects are removed from event properties.                  |

Distinct, session, window and device IDs have a 400-code-unit limit. IDs and event names cannot be blank or contain surrounding whitespace, controls or isolated UTF-16 surrogates. Placeholder identities such as `guest`, `undefined` and `[object Object]` are rejected. Keep anonymous IDs unique per signed-out session and reset the client at logout.

By default, `sent_at` or the `PostHog-Request-Timestamp` header adjusts explicit timestamps for [client clock skew](https://posthog.com/docs/data/timestamps). Signed requests ignore the unsigned SDK header. Set `historical_migration: true` on the envelope, `$ignore_sent_at: true` on the event or `options.disable_skew_correction: true` to preserve original timestamps. Times before the Unix epoch or more than 23 hours ahead of receipt are rejected.

## Identity and privacy

Use `$identify` with the canonical account as `distinct_id` and the former anonymous ID as `$anon_distinct_id`. For `$create_alias`, supply the additional ID in `properties.alias`. Ordinary captures never create links from arbitrary properties. An explicit `$is_identified: true` or a matching `$user_id` can mark an identity as known when trusted profile processing is enabled. See [PostHog person profiles](https://posthog.com/docs/data/persons) and the [Waymark browser client](sdk.md).

A request that names an opted-out or erased ID is refused whole with HTTP 422. Each Worker isolate refreshes that list once a minute, and readers hide whatever was accepted in between. See [withdrawal and erasure](../../../docs/privacy.md).

To suppress profile updates on an ordinary event use `$process_person_profile: false`, or `options.process_person_profile: false` for v1. Options take precedence. Send booleans. Combining profile opt-out with an identify or alias fails validation. Forced merges via `$merge_dangerously` are rejected.

For projects requiring signed identities, issue identity and profile mutations from an authenticated backend. [Sign the exact body bytes](identity.md#server-authorized-identity), including compression. Use the same UUIDs on retries and keep admin credentials off clients. A public write key by itself proves no account ownership.

The decoder removes common IP and credential fields recursively, including `$ip`, `token`, `api_key`, `Authorization`, cookies and passwords. For recognized absolute URL and referrer properties it removes URL credentials, fragments and common sensitive query parameters while retaining campaign attribution. This filter cannot detect every secret or personal value. Allowlist properties at the source, avoid private data in paths, and never send credentials as event names or identifiers.
