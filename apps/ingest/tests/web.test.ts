import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Window } from "happy-dom";
import type { Capture } from "@waystone/protocol/contract";
import handler, { type Collector } from "../src/handler.ts";

test("posthog-js sends an identify and a pagehide batch through the capture handler offline", async () => {
  const key = "phc_synthetic_write_key";
  const events: Capture[] = [];
  const journal = {
    async ingest(rows: Capture[]) {
      events.push(...rows);
      return { accepted: rows.length, duplicates: 0, conflicts: 0 };
    },
    async resolve() {},
    async status() {},
    async retry() {},
  };
  const env: Collector = {
    FACTS: {
      async send() {
        assert.fail("unexpected fact delivery");
      },
    },
    PROJECTS: JSON.stringify([{ id: "demo", key }]),
    JOURNALS: { getByName: () => journal },
  };
  const browser = new Window({
    url: "https://app.invalid/read?token=private&utm_source=campaign",
    settings: {
      disableJavaScriptFileLoading: true,
      disableCSSFileLoading: true,
      disableIframePageLoading: true,
      disableJavaScriptEvaluation: true,
    },
  });
  // Import the actual client after installing a synthetic window. Block all
  // network transports and background timers. pagehide triggers the batch flush.
  const original = new Map<string, PropertyDescriptor | undefined>();
  function expose(name: string, value: unknown) {
    original.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { value, configurable: true });
  }
  const requests: Promise<Response>[] = [];
  function send(url: string, init: RequestInit) {
    const pending = (async () => {
      assert.equal(new URL(url).origin, "https://collector.invalid");
      const body =
        init.body instanceof Blob ||
        (init.body &&
          typeof init.body === "object" &&
          "arrayBuffer" in init.body)
          ? await (init.body as Blob).arrayBuffer()
          : init.body;
      return handler.fetch(
        new Request(url, { ...init, method: "POST", body }),
        env,
      );
    })();
    requests.push(pending);
    return pending;
  }
  try {
    for (const name of [
      "window",
      "document",
      "navigator",
      "location",
      "history",
      "self",
      "localStorage",
      "sessionStorage",
      "screen",
      "HTMLElement",
      "Element",
      "Node",
      "MutationObserver",
    ] as const) {
      expose(name, browser[name]);
    }
    Object.defineProperty(browser.navigator, "sendBeacon", {
      value: (url: string, body: BodyInit) => {
        send(url, { body });
        return true;
      },
    });
    Object.defineProperty(browser, "fetch", { value: send });
    Object.defineProperty(browser, "XMLHttpRequest", {
      value: class {
        withCredentials = true;
      },
    });
    expose("fetch", send);
    expose("XMLHttpRequest", browser.XMLHttpRequest);
    expose("setTimeout", () => 1);
    expose("setInterval", () => 1);
    const { posthog } = createRequire(import.meta.url)(
      "posthog-js",
    ) as typeof import("posthog-js");
    posthog.init(key, {
      api_host: "https://collector.invalid",
      api_transport: "fetch",
      autocapture: false,
      capture_exceptions: false,
      capture_pageview: false,
      capture_pageleave: false,
      disable_session_recording: true,
      disable_surveys: true,
      disable_external_dependency_loading: true,
      advanced_disable_decide: true,
      advanced_disable_flags: true,
      opt_out_useragent_filter: true,
    });
    const anonymous = posthog.get_distinct_id();
    posthog.capture("article_opened");
    posthog.identify("account-42", { plan: "pro" }, { source: "organic" });
    posthog.capture("article_saved");
    posthog.alias("legacy-42", "account-42");
    browser.dispatchEvent(new browser.Event("pagehide"));
    // Compression and fetch can finish after the beacon.
    for (let i = 0; i < 100 && requests.length < 2; i++) await delay(10);
    const responses = await Promise.all(requests);
    assert.equal(responses.length, 2);
    for (const response of responses) assert.equal(response.status, 200);
    assert.equal(events.length, 4);
    const byName = Object.fromEntries(events.map((e) => [e.event, e]));
    assert.equal(byName.article_opened.distinctId, anonymous);
    assert.equal(byName.article_opened.processProfile, false);
    assert.equal(byName.article_saved.distinctId, "account-42");
    assert.equal(byName.article_saved.identified, true);
    assert.equal(byName.$identify.anonymousId, anonymous);
    assert.equal(byName.$identify.set.plan, "pro");
    assert.equal(byName.$identify.setOnce.source, "organic");
    assert.equal(byName.$create_alias.alias, "legacy-42");
    assert.doesNotMatch(
      JSON.stringify(events),
      /private|phc_synthetic_write_key/,
    );
  } finally {
    for (const [name, descriptor] of original) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
    await browser.happyDOM.abort();
  }
});
