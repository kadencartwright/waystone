import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { URL } from "node:url";
import { runInNewContext } from "node:vm";
import { Effect } from "effect";
import { decode } from "../src/decode.ts";
import { demo, local } from "./local.ts";

const source = readFileSync(
  new URL("../public/waymark.js", import.meta.url),
  "utf8",
);

class StorageMock extends Map<string, string> {
  setItem(key: string, value: string) {
    this.set(key, value);
  }
  getItem(key: string) {
    return this.get(key) ?? null;
  }
  removeItem(key: string) {
    this.delete(key);
  }
}

type Props = Record<string, unknown>;
type BatchEvent = {
  uuid: string;
  event: string;
  distinct_id: string;
  timestamp: string;
  properties: Props;
};
type Client = {
  capture(name: string, properties?: Props): string | false;
  identify(id: string, set?: Props, setOnce?: Props): string | false;
  adopt(id: string): boolean;
  get_anonymous_id(): string | null;
  register(properties: Props): void;
  get_distinct_id(): string | null;
  get_session_id(): string | null;
  opt_out_capturing(): void;
  opt_in_capturing(): void;
  has_opted_out_capturing(): boolean;
  onIdentityChange(listener: () => void): () => void;
  reset(): void;
  flush(): Promise<boolean>;
};

function accepted(batch: BatchEvent[]) {
  return Response.json({
    status: 1,
    accepted: batch.length,
    duplicates: 0,
    conflicts: 0,
  });
}

function browser(
  options: {
    dataset?: Record<string, string>;
    local?: StorageMock;
    session?: StorageMock;
    blocked?: boolean;
    reply?: (
      events: BatchEvent[],
      signal: AbortSignal,
      request: Request,
    ) => Response | Promise<Response>;
  } = {},
) {
  const local = options.local ?? new StorageMock();
  const session = options.session ?? new StorageMock();
  const calls: BatchEvent[][] = [];
  const timers = new Map<number, { delay: number; run: () => unknown }>();
  let now = Date.now(),
    seq = 0;
  const handlers: Record<string, (e: Props) => void> = {};
  const addEventListener = (name: string, callback: (e: Props) => void) => {
    handlers[name] = callback;
  };
  const location = new URL("https://site.example/path?secret=hidden#private");
  const history = {
    pushState(_state: unknown, _unused: string, path: string) {
      location.href = new URL(path, location).href;
    },
    replaceState(_state: unknown, _unused: string, path: string) {
      location.href = new URL(path, location).href;
    },
  };
  const document = {
    currentScript: {
      src: "https://events.example/waymark.js",
      dataset: { key: "test-key", ...options.dataset },
    },
    addEventListener,
    visibilityState: "visible",
  };
  const window = {
    addEventListener,
    get localStorage() {
      if (options.blocked) throw Error("blocked");
      return local;
    },
    get sessionStorage() {
      if (options.blocked) throw Error("blocked");
      return session;
    },
  };
  const context = {
    window,
    document,
    location,
    history,
    URL,
    TextEncoder,
    crypto,
    AbortController,
    Date: class extends Date {
      static now() {
        return now;
      }
    },
    setTimeout: (run: () => unknown, delay: number) => {
      timers.set(++seq, { delay, run });
      return seq;
    },
    clearTimeout: (id: number) => timers.delete(id),
    async fetch(
      url: URL,
      init: {
        method: string;
        body: string;
        keepalive: boolean;
        credentials: string;
        referrerPolicy: string;
        headers: Record<string, string>;
        signal: AbortSignal;
      },
    ) {
      assert.equal(url.href, "https://events.example/i/v0/e/");
      assert.equal(init.method, "POST");
      assert.equal(init.keepalive, true);
      assert.equal(init.credentials, "omit");
      assert.equal(init.referrerPolicy, "no-referrer");
      assert.match(init.headers["Content-Type"], /^text\/plain/);
      assert(Buffer.byteLength(init.body) <= 49152);
      const { api_key, batch } = JSON.parse(init.body);
      assert.equal(api_key, document.currentScript.dataset.key);
      assert(batch.length > 0 && batch.length <= 50);
      calls.push(batch);
      const request = new Request(url.href, {
        method: init.method,
        headers: init.headers,
        body: init.body,
      });
      return options.reply
        ? options.reply(batch, init.signal, request)
        : accepted(batch);
    },
  };
  runInNewContext(source, context);
  return {
    client: (window as typeof window & { waymark: Client }).waymark,
    calls,
    local,
    session,
    history,
    document,
    timers,
    advance(ms: number) {
      now += ms;
    },
    emit(name: string, event: Props = {}) {
      handlers[name](event);
    },
    async runTimer() {
      const [id, timer] = Array.from(timers)[0];
      timers.delete(id);
      await timer.run();
    },
  };
}

test("identity subscribers invalidate flag sessions on account, tab, logout and consent changes", () => {
  const { client, emit, local } = browser();
  let changes = 0;
  const stop = client.onIdentityChange(() => changes++);
  client.identify("a");
  client.identify("a", { name: "new" });
  client.adopt("b");
  assert.equal(changes, 2);
  local.setItem(
    "waymark:test-key:actor",
    JSON.stringify({ id: "c", device: "device", known: true }),
  );
  emit("storage", { key: "waymark:test-key:actor" });
  assert.equal(client.get_distinct_id(), "c");
  client.reset();
  client.opt_out_capturing();
  client.opt_in_capturing();
  assert.equal(changes, 6);
  stop();
  client.identify("d");
  assert.equal(changes, 6);
});

test("data-project migrates consent, actor and pending work once and survives rotation", async () => {
  const prior = browser();
  prior.client.opt_in_capturing();
  prior.client.adopt("member");
  const uuid = prior.client.capture("view");
  const session = prior.client.get_session_id();
  const dataset = { project: "prod", optOut: "true" };
  const m = browser({ ...prior, dataset });
  assert.equal(m.client.get_distinct_id(), "member");
  assert.equal(m.client.get_session_id(), session);
  assert.equal(m.local.has("waymark:test-key:actor"), false);
  await m.client.flush();
  assert.equal(m.calls[0][0].uuid, uuid);
  const rotated = browser({ ...m, dataset: { ...dataset, key: "next-key" } });
  assert.equal(rotated.client.get_distinct_id(), "member");
  assert.equal(rotated.client.get_session_id(), session);
  assert.equal(rotated.timers.size, 0);
  const other = browser({ ...m, dataset: { project: "test", optOut: "true" } });
  assert.equal(other.client.get_distinct_id(), null);
  rotated.client.opt_out_capturing();
  prior.client.identify("stale");
  const again = browser({ ...prior, dataset: { project: "prod" } });
  assert.equal(again.client.get_distinct_id(), null);
  again.client.opt_in_capturing();
  assert.equal(again.client.get_anonymous_id(), again.client.get_distinct_id());
});

test("an existing key-scoped opt-out survives migration", () => {
  const prior = browser();
  prior.client.opt_out_capturing();
  const m = browser({ ...prior, dataset: { project: "prod" } });
  assert.equal(m.client.capture("view"), false);
});

test("identity merges only an anonymous ID, isolates account switches, and resets on logout", async () => {
  const { client, calls } = browser();
  const anon = client.get_distinct_id();
  client.register({ tier: "free", $anon_distinct_id: "forged" });
  client.capture("view", { $is_identified: true });
  client.identify("account-a", { plan: "pro" }, { ref: "search" });
  client.identify("account-a", { plan: "team" });
  client.identify("account-b");
  client.capture("download");
  client.reset();
  client.capture("view");
  assert.equal(
    client.capture("$identify", { $anon_distinct_id: "account-a" }),
    false,
  );
  assert.equal(await client.flush(), true);
  const [view, first, update, second, download, reset] = calls[0];
  assert.equal(view.distinct_id, anon);
  assert.equal(view.properties.$is_identified, false);
  assert.equal(view.properties.$anon_distinct_id, undefined);
  assert.equal(view.properties.tier, "free");
  assert.equal(first.event, "$identify");
  assert.equal(first.distinct_id, "account-a");
  assert.equal(first.properties.$anon_distinct_id, anon);
  assert.equal(first.properties.$session_id, view.properties.$session_id);
  assert.equal(first.properties.$device_id, view.properties.$device_id);
  assert.deepEqual(first.properties.$set, { plan: "pro" });
  assert.deepEqual(first.properties.$set_once, { ref: "search" });
  assert.equal(update.properties.$anon_distinct_id, undefined);
  assert.equal(second.properties.$anon_distinct_id, undefined);
  assert.equal(second.properties.tier, undefined);
  assert.notEqual(second.properties.$session_id, first.properties.$session_id);
  assert.notEqual(second.properties.$device_id, first.properties.$device_id);
  assert.equal(download.distinct_id, "account-b");
  assert.equal(download.properties.$is_identified, true);
  assert.equal(reset.properties.$is_identified, false);
  assert.notEqual(reset.distinct_id, anon);
  assert.notEqual(reset.distinct_id, "account-b");
  assert.notEqual(reset.properties.$session_id, second.properties.$session_id);
});

test("retries the same frozen records on throttle, network failures and reload", async () => {
  let n = 0;
  const b = browser({
    reply: () => {
      if (n++ === 0)
        return new Response(null, {
          status: 429,
          headers: { "Retry-After": "4" },
        });
      throw Error("offline");
    },
  });
  const props = { plan: "pro" };
  const id = b.client.capture("trial", props);
  props.plan = "team";
  b.client.identify("account");
  assert.equal(await b.client.flush(), false);
  assert.equal(b.calls[0][0].uuid, id);
  assert.equal(b.calls[0][0].properties.plan, "pro");
  assert.equal(Array.from(b.timers.values())[0].delay, 4000);
  await b.runTimer();
  assert.deepEqual(b.calls[1], b.calls[0]);
  const next = browser(b);
  assert.equal(next.client.get_distinct_id(), "account");
  await next.runTimer();
  assert.deepEqual(next.calls, [b.calls[0]]);
  assert.equal(next.session.has("waymark:test-key:pending"), false);
  next.client.capture("after");
  await next.client.flush();
  assert.equal(
    next.calls[1][0].properties.$session_id,
    b.calls[0][0].properties.$session_id,
  );
});

test("stays within keepalive, row and queue limits, even with multibyte text", async () => {
  const { client, calls } = browser();
  assert.equal(client.capture(""), false);
  assert.equal(client.capture("invalid", { value: 1n }), false);
  assert.equal(client.capture("invalid", { value: "🍊".repeat(5000) }), false);
  for (let i = 0; i < 5; i++)
    assert(client.capture("large", { value: "🍊".repeat(3900) }));
  for (let i = 5; i < 500; i++) assert(client.capture("event", { index: i }));
  assert.equal(client.capture("overflow"), false);
  assert(await client.flush());
  assert.equal(calls[0].length, 3);
  assert(calls.some((batch) => batch.length === 50));
  assert.equal(new Set(calls.flat().map(({ uuid }) => uuid)).size, 500);
  assert(client.capture("after"));
});

test("isolates permanently rejected events and continues draining", async () => {
  const { client, calls } = browser({
    reply: (batch) =>
      batch.some((e) => e.event === "bad")
        ? new Response(null, { status: 400 })
        : accepted(batch),
  });
  for (const event of ["first", "bad", "last"]) client.capture(event);
  assert.equal(await client.flush(), false);
  assert.deepEqual(
    calls
      .filter((batch) => batch.length === 1)
      .flat()
      .map((e) => e.event),
    ["first", "bad", "last"],
  );
  assert.equal(await client.flush(), true);
});

test("opt-out clears pending records, stops an in-flight request, and persists", async () => {
  const b = browser({
    dataset: { optOut: "true", pageviews: "true" },
    reply: (_, signal) =>
      new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(Error("aborted"))),
      ),
  });
  assert.equal(b.client.capture("early"), false);
  assert.equal(b.client.get_distinct_id(), null);
  assert.equal(b.session.size + b.local.size, 0);
  b.client.opt_in_capturing();
  const previous = b.client.get_distinct_id();
  b.client.capture("pending");
  const sending = b.client.flush();
  b.client.opt_out_capturing();
  assert.equal(await sending, false);
  assert.equal(b.session.size, 0);
  assert.equal(b.local.size, 1);
  const next = browser(b);
  assert(next.client.has_opted_out_capturing());
  assert.equal(next.client.identify("account"), false);
  next.client.opt_in_capturing();
  assert.notEqual(next.client.get_distinct_id(), previous);
  next.emit("storage", { key: "waymark:test-key:consent", newValue: "false" });
  assert.equal(next.client.capture("other tab"), false);
});

test("pageviews are opt-in and omit query strings, fragments and duplicate paths", async () => {
  const b = browser({ dataset: { pageviews: "true" }, blocked: true });
  b.history.pushState({}, "", "/route?q=sensitive");
  b.history.replaceState({}, "", "/route#secret");
  b.emit("popstate");
  b.advance(30 * 60 * 1000);
  b.history.pushState({}, "", "/next");
  b.document.visibilityState = "hidden";
  b.emit("visibilitychange");
  assert.equal(b.calls.length, 1);
  assert(await b.client.flush());
  const [events] = b.calls;
  assert.deepEqual(
    events.map((e) => e.properties.$pathname),
    ["/path", "/route", "/next"],
  );
  assert(
    events.every(
      (e) => e.event === "$pageview" && e.properties.$host === "site.example",
    ),
  );
  assert.doesNotMatch(JSON.stringify(events), /secret|private|sensitive/);
  assert.equal(events[0].distinct_id, events[2].distinct_id);
  assert.notEqual(
    events[0].properties.$session_id,
    events[2].properties.$session_id,
  );
});

test("serializes concurrent flushes and preserves captures added during delivery", async () => {
  const b = browser();
  b.client.capture("first");
  b.emit("pagehide");
  assert.equal(b.calls.length, 1);
  b.client.capture("second");
  await Promise.all([b.client.flush(), b.client.flush()]);
  assert.deepEqual(
    b.calls.flat().map((e) => e.event),
    ["first", "second"],
  );
});

test("adopts server-confirmed identities without issuing browser profile mutations", async () => {
  const { client, calls } = browser();
  assert.equal(client.get_anonymous_id(), client.get_distinct_id());
  assert.equal(client.identify("guest"), false);
  assert.equal(client.identify(" account "), false);
  assert.equal(client.adopt("anonymous"), false);
  assert.equal(client.capture("$merge_dangerously"), false);
  assert(client.adopt("account"));
  assert.equal(client.get_anonymous_id(), null);
  client.capture("signed", {
    $set: { plan: "pro" },
    $unset: ["first"],
    $anon_distinct_id: "fake",
  });
  assert(await client.flush());
  assert.equal(calls[0].length, 1);
  const [{ event, properties, distinct_id }] = calls[0];
  assert.equal(event, "signed");
  assert.equal(distinct_id, "account");
  assert.equal(properties.$is_identified, true);
  assert.equal(properties.$set, undefined);
  assert.equal(properties.$unset, undefined);
  assert.equal(properties.$anon_distinct_id, undefined);
});

test("the Worker decoder accepts the browser wire format and sees one anonymous link", async () => {
  const { client } = browser({
    async reply(batch, _signal, request) {
      const { events, key } = await Effect.runPromise(
        decode(request, Date.now()),
      );
      assert.equal(key, "test-key");
      const [view, first, second] = events;
      assert.equal(view.identified, false);
      assert.equal(first.identified, true);
      assert.equal(first.anonymousId, view.distinctId);
      assert.deepEqual(first.set, { tier: "pro" });
      assert.deepEqual(first.setOnce, { plan: "first" });
      assert.equal(second.identified, true);
      assert.equal(second.anonymousId, undefined);
      return accepted(batch);
    },
  });
  client.register({
    $user_id: client.get_distinct_id(),
    anon_distinct_id: "bad",
    token: "other",
  });
  client.capture("visit");
  client.identify("first", { tier: "pro" }, { plan: "first" });
  client.identify("second");
  assert(await client.flush());
});

test("retries incomplete receipts and clears duplicate acknowledgements", async () => {
  const replies = [
    new Response("<html>wrong route</html>"),
    Response.json({ status: 1, accepted: 0, duplicates: 0, conflicts: 0 }),
    Response.json({ status: 1, accepted: 0, duplicates: 1, conflicts: 0 }),
  ];
  const { client, calls } = browser({ reply: () => replies.shift()! });
  const uuid = client.capture("saved");
  assert.equal(await client.flush(), false);
  assert.equal(await client.flush(), false);
  assert.equal(await client.flush(), true);
  assert.equal(await client.flush(), true);
  assert.deepEqual(
    calls.map((batch) => batch[0].uuid),
    [uuid, uuid, uuid],
  );
});

test("reports a conflicting identity without resending accepted events", async () => {
  const { client, calls } = browser({
    reply: () =>
      Response.json({ status: 1, accepted: 1, duplicates: 0, conflicts: 1 }),
  });
  client.identify("account");
  assert.equal(await client.flush(), false);
  assert.equal(await client.flush(), true);
  assert.equal(calls.length, 1);
});

test("a lost browser acknowledgement replays safely through the local Worker and SQLite journal", async (t) => {
  const { mf, admin, dispose } = await local([demo]);
  t.after(dispose);
  const receipts: unknown[] = [];
  const { client } = browser({
    dataset: { key: demo.key },
    async reply(_events, _signal, request) {
      const response = await mf.dispatchFetch(request.url, {
        method: "POST",
        headers: {
          "Content-Type": request.headers.get("Content-Type")!,
          Origin: "https://site.example",
        },
        body: await request.text(),
      });
      const payload = await response.text();
      receipts.push(JSON.parse(payload));
      if (receipts.length === 1) throw Error("lost acknowledgement");
      return new Response(payload, { status: response.status });
    },
  });
  const anon = client.get_anonymous_id()!;
  client.capture("article_opened");
  client.identify("acct-20", { plan: "pro" });
  client.capture("article_saved");
  assert.equal(await client.flush(), false);
  assert.equal(await client.flush(), true);
  assert.deepEqual(receipts, [
    { status: 1, accepted: 3, duplicates: 0, conflicts: 0 },
    { status: 1, accepted: 0, duplicates: 3, conflicts: 0 },
  ]);
  assert.deepEqual(await admin("resolve", demo, anon), {
    distinct_id: anon,
    person_id: "acct-20",
    is_identified: true,
    properties: { plan: "pro" },
  });
});
