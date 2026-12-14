# Browser capture

Load the client once over HTTPS. Use the project's public ingestion key and allow the site's exact origin in project configuration. The client posts to `/i/v0/e/` on the script's origin. If you copy `public/waymark.js` onto your site, use `data-host="https://events.example.com"` to select a different collector. Allow that host in your site's Content Security Policy for both scripts and connections.

```html
<script
  src="https://events.example.com/waymark.js"
  data-key="YOUR_PUBLIC_WRITE_KEY"
  data-project="production"
  data-opt-out="true"
></script>
```

With this example, ask for consent before calling `waymark.opt_in_capturing()`. A saved opt-in or opt-out takes precedence over the initial `data-opt-out` setting. With no setting and no saved choice, capture is enabled. No pageviews are sent by default.

```js
// Run only after consent.
waymark.opt_in_capturing();
waymark.register({ app: "reader" });
waymark.capture("article_opened", { article_id: "art-17" });

// For projects allowing client-side profile updates.
waymark.identify("acct-20", { plan: "pro" }, { acquisition: "organic" });
waymark.capture("article_saved", { article_id: "art-17" });
await waymark.flush();
waymark.reset(); // at logout
```

Use opaque account IDs. Avoid putting secrets, email addresses or user-entered text in events. `register` adds properties to future events in this page. Event-specific properties take precedence. The SDK controls identity fields. Use `identify(id, set, setOnce)` for profile updates.

## Identity and consent

Set `data-project` to the stable project ID for this environment. Before rotating a public key, deploy that attribute while the original key is still valid. The client migrates consent, actor, session and queued events from the current key once. Later key rotations retain the project namespace. Omitting the attribute keeps the legacy key-scoped behavior. Use different IDs for different environments that share an origin.

Use `const unsubscribe = waymark.onIdentityChange(listener)` to invalidate flags on login, account change, logout, consent changes or a change in another tab. Call `unsubscribe()` on teardown. The listener receives no identity or credentials. Fetch a fresh scoped session from the application backend after an account change.

- Anonymous events have a random ID. On first login, `$identify` carries the previous `$anon_distinct_id`, the new distinct ID and optional `$set` and `$set_once` objects. Another call for the same account only updates its profile. Switching accounts clears registered properties and rotates the device and session identifiers without linking the two accounts.
- Call `reset()` at logout. Pending events retain their captured IDs. The next event starts a new anonymous identity. `get_distinct_id()` returns the current ID. `get_anonymous_id()` returns null once identified.
- For projects with `requireSignedIdentity`, send `waymark.get_anonymous_id()` to your own server during login. Have the server verify the account, send a signed `$identify` for that account and include the anonymous ID only when it exists. After successful binding, call `waymark.adopt(verifiedAccountId)` in the browser. This sets the ID for subsequent captures without sending a profile update. Keep all signing keys server-side. Client event data is untrusted and cannot establish account ownership.
- Identity and consent use project-scoped local storage shared by tabs. Sessions and unsent payloads use session storage per tab. A session rotates after 30 minutes of inactivity. Storage restrictions can reduce persistence to memory for the current page. Use `opt_out_capturing()` to clear the local queue and identifiers and stop collection. Events already received by the collector remain there.

## Pageviews and delivery

Add `data-pageviews="true"` to track the initial page and subsequent pathname changes through the History API. Only the host and pathname are included as page context. Use manual capture if your paths contain private data. If the initial page renders before consent, capture the first permitted view manually.

`capture` and `identify` return an event UUID on enqueue or `false` for disabled, invalid, oversized or over-capacity input. An event can use up to 16 KiB including metadata. The client retains up to 500 pending events or 1 MiB of serialized events. Check for `false` if a capture is critical.

The client schedules delivery after two seconds, at 50 events or when the page hides. Requests contain up to 50 events and 48 KiB. Network failures, incomplete receipts, throttling and service failures retain events for backoff and retry with the original UUIDs. The client splits invalid batches to isolate rejected records. `await waymark.flush()` requests immediate delivery and returns false if capture was disabled, delivery was deferred, a record was rejected or an identity conflict was reported. Conflicts leave the original link in place. Accepted records are removed from the local queue.

Browser delivery is best effort. Pending records normally survive a same-tab reload, but closing the tab, browser keepalive limits and storage restrictions can lose events. Capture essential business events on the server. A retried event must keep the same source and UUID. Coordinated browser, public and server delivery have independent UUID namespaces, so avoid submitting a business event through multiple routes.
