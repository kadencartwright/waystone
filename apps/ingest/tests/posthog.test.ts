import assert from "node:assert/strict";
import test from "node:test";
import { PostHog } from "posthog-node";
import handler from "../src/handler.ts";
import { stubbed } from "./stubbed.ts";

test("posthog-node sends a gzip v1 batch and accepts Waymark's per-UUID receipts", async () => {
  const key = "phc_offline_test_key";
  const session = "0192780a-ce8a-71d1-87ce-07414128d002";
  const uuid = "0192780a-ce8a-71d1-87ce-07414128d003";
  const { env, ctx, events, identityFacts } = stubbed([{ id: "reader", key }]);

  const responses: Response[] = [];
  const errors: unknown[] = [];
  const client = new PostHog(key, {
    host: "https://collector.invalid",
    flushInterval: 0,
    captureMaxRetries: 0,
    // Dispatch in process. No network or Cloudflare account is involved.
    async fetch(url, { method, headers, body }) {
      const request = new Request(url, { method, headers, body });
      assert.equal(
        request.url,
        "https://collector.invalid/i/v1/analytics/events",
      );
      assert.equal(request.headers.get("authorization"), "Bearer " + key);
      assert.equal(request.headers.get("content-encoding"), "gzip");
      const response = await handler.fetch(request, env, ctx);
      responses.push(response.clone());
      return response;
    },
  });
  client.on("error", (error) => errors.push(error));
  try {
    client.capture({
      event: "article_opened",
      distinctId: "anon-1",
      properties: { article_id: "art-17", $session_id: session },
      options: { process_person_profile: false },
      uuid,
    });
    client.identify({
      distinctId: "acct-20",
      properties: {
        $anon_distinct_id: "anon-1",
        $set: { plan: "pro" },
        $set_once: { acquisition: "organic" },
      },
    });
    client.alias({ distinctId: "acct-20", alias: "legacy-20" });
    await client.flush();
  } finally {
    await client.shutdown();
  }

  assert.deepEqual(errors, []);
  assert(events.every((e) => e.project_id === "reader"));
  assert.equal(responses.length, 1);
  assert.equal(responses[0].ok, true);
  const { results } = (await responses[0].json()) as {
    results: Record<string, { result: string }>;
  };
  assert.deepEqual(
    Object.keys(results).sort(),
    events.map((e) => e.uuid).sort(),
  );
  assert(Object.values(results).every((item) => item.result === "ok"));
  assert.deepEqual(
    events.map((e) => e.event),
    ["article_opened", "$identify", "$create_alias"],
  );
  const opened = events[0];
  assert.equal(opened.uuid, uuid);
  assert.equal(opened.session_id, session);
  assert.equal(JSON.parse(opened.properties_json).article_id, "art-17");
  // The event that opted out of person processing leaves no identity row.
  assert.deepEqual(
    identityFacts.map((f) => [
      f.event,
      f.distinct_id,
      f.source_id,
      f.set_json,
      f.set_once_json,
    ]),
    [
      ["$identify", "acct-20", "anon-1", "{}", "{}"],
      ["$create_alias", "acct-20", "legacy-20", "{}", "{}"],
      ["$set", "acct-20", "", '{"plan":"pro"}', '{"acquisition":"organic"}'],
    ],
  );
});
