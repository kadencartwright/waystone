import assert from "node:assert/strict";
import test from "node:test";
import { PostHog } from "posthog-node";
import type { Capture } from "@waystone/protocol/contract";
import handler, { type Collector } from "../src/handler.ts";

test("posthog-node sends a gzip v1 batch and accepts Waymark's per-UUID receipts", async () => {
  const key = "phc_offline_test_key";
  const session = "0192780a-ce8a-71d1-87ce-07414128d002";
  const uuid = "0192780a-ce8a-71d1-87ce-07414128d003";
  const captured: Capture[] = [];
  const projects: string[] = [];
  const env: Collector = {
    FACTS: {
      async send() {
        assert.fail("unexpected fact delivery");
      },
    },
    PROJECTS: JSON.stringify([{ id: "reader", key }]),
    JOURNALS: {
      getByName(name) {
        assert.equal(name, "reader");
        return {
          async status() {
            assert.fail("unexpected status lookup");
          },
          async resolve() {
            assert.fail("unexpected identity lookup");
          },
          async retry() {
            assert.fail("unexpected manual retry");
          },
          async ingest(events, projectId, _now, trusted) {
            assert(trusted);
            projects.push(projectId);
            captured.push(...events);
            return { accepted: events.length, duplicates: 0, conflicts: 0 };
          },
        };
      },
    },
  };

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
      const response = await handler.fetch(request, env);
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
  assert.deepEqual(projects, ["reader"]);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].ok, true);
  const { results } = (await responses[0].json()) as {
    results: Record<string, { result: string }>;
  };
  assert.deepEqual(
    Object.keys(results).sort(),
    captured.map((e) => e.uuid).sort(),
  );
  assert(Object.values(results).every((item) => item.result === "ok"));
  assert.deepEqual(
    captured.map((e) => e.event),
    ["article_opened", "$identify", "$create_alias"],
  );
  const [opened, identified, alias] = captured;
  assert.equal(opened.uuid, uuid);
  assert.equal(opened.processProfile, false);
  assert.equal(opened.properties.article_id, "art-17");
  assert.equal(opened.properties.$session_id, session);
  assert.equal(identified.distinctId, "acct-20");
  assert.equal(identified.anonymousId, "anon-1");
  assert.deepEqual(identified.set, { plan: "pro" });
  assert.deepEqual(identified.setOnce, { acquisition: "organic" });
  assert.equal(alias.distinctId, "acct-20");
  assert.equal(alias.alias, "legacy-20");
});
