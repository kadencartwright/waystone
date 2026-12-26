import assert from "node:assert/strict";
import { it } from "@alchemy.run/test";
import { Effect, Schema as S } from "effect";
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing";
import { checkToolSchemaDrift } from "@waystone/alchemy-product/Mcp";
import { evaluate } from "@waystone/alchemy-product/Flags";
import { initial, fastPath } from "../src/catalog/flags.ts";
import {
  activation,
  SubscriptionActivated,
  voided,
  InvoiceVoided,
} from "../src/catalog/events.ts";
import { explore, csv } from "../src/analytics/explorer.ts";
import { conversion, scorecard } from "../src/analytics/studio.ts";
import { calendar, creator, snapshot } from "../src/analytics/creator.ts";
import { callTool } from "../src/ui/mcp.ts";
import { Cadence, Msg, Run } from "../src/ui/shell.ts";
import { local } from "./local.ts";

it("keeps 200 browser events off D1 and returns new decisions on the qualifying capture", async () => {
  await using f = await local();
  const { sdk, runtime: r } = f;
  const before = await r.ops("Free");
  for (let i = 0; i < 100; i++) {
    await sdk.capture("PageViewed", { path: "/" });
    await sdk.capture("PlaybackHeartbeat", { episode: "ep-1", seconds: i });
  }
  assert.equal(sdk.size, 0);
  const after = await r.ops("Free");
  assert.equal(after.writes, before.writes);
  assert.equal(after.rows - before.rows, 200);
  assert.equal(sdk.flag("post_episode_experience", ""), "standard-share");
  let observed: unknown;
  sdk.onFlags((d) => {
    observed = d.post_episode_experience.value;
  });
  await sdk.capture("UpgradeModalInteracted", { episode: "ep-2" });
  assert.equal((await r.ops("Free")).rows, after.rows + 1);
  const result = (await f.responses[0].json()) as { flags: typeof before };
  assert.equal(
    result.flags.decisions.post_episode_experience.value,
    "tailored-upgrade",
  );
  assert.equal(observed, "tailored-upgrade");
  for (let i = 0; i < 3; i++)
    await sdk.capture("EpisodeCompleted", { episode: "ep-1" });
  assert.equal(sdk.flag("streak_celebration_toast", false), true);
  f.advance(168 * 3600000 + 1);
  await sdk.flags();
  assert.equal(sdk.flag("post_episode_experience", ""), "standard-share");
  assert.equal(sdk.flag("streak_celebration_toast", false), false);
});
it("excludes private billing data and enforces audience provenance even below the browser allowlist", async () => {
  await using f = await local();
  const fields = {
    id: "order",
    listener: "Free",
    email: "sensitive",
    paymentSecret: "private",
  };
  assert.deepEqual(
    activation(new SubscriptionActivated({ ...fields, plan: "Pro" }), 1)
      .properties,
    { plan: "Pro" },
  );
  assert.deepEqual(
    voided(new InvoiceVoided({ ...fields, reasonCode: 3 }), 1).properties,
    { reasonCode: 3 },
  );
  const { session } = await f.call<{ session: string }>("/_product/session");
  const spoof = {
    name: "SubscriptionActivated",
    uuid: "fake",
    properties: { plan: "Pro" },
    at: 1,
  };
  assert.equal(
    (
      await f.send("/_product/e", {
        method: "POST",
        headers: { "x-product-session": session },
        body: JSON.stringify(spoof),
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await f.runtime.app.capture({
        ...spoof,
        source: "browser",
        subject: "Free",
      })
    ).realtimeUpdated,
    false,
  );
  await f.sdk.flags();
  assert.equal(f.sdk.flag("offline_downloads", false), false);
  await f.call("/api/subscription", {});
  await f.sdk.flags();
  assert.equal(f.sdk.flag("offline_downloads", false), true);
  assert.deepEqual((await f.runtime.ops("Free")).cohorts, [
    "paid_subscribers@1",
  ]);
  assert.deepEqual((await f.runtime.ops("Org Owner")).cohorts, [
    "org_owners@1",
    "paid_subscribers@1",
  ]);
});
it("counts verified renders once, fences evidence and keeps the pilot population on promotion", async () => {
  await using f = await local();
  type Report = ReturnType<ReturnType<typeof scorecard>["report"]>;
  const report = () => f.call<Report>("/api/studio");
  const before = await report();
  await f.sdk.flags();
  await f.sdk.capture("SharePromptRendered", {
    episode: "ep-1",
    variant: "wrong",
  });
  assert.deepEqual((await report()).arms, before.arms);
  const input = { episode: "ep-1", variant: "control" };
  await f.sdk.capture("SharePromptRendered", input);
  await f.sdk.capture("SharePromptRendered", input);
  assert.equal((await report()).arms[0].n, before.arms[0].n + 1);
  const propose = async () =>
    (await f.call<Report>("/api/review/propose", { winner: "test" })).pending!;
  const p = await propose();
  await f.call("/api/review/approve", { ...p, reviewer: p.author }, 409);
  await f.sdk.capture("ShareLinkCreated", { episode: "ep-1" });
  await f.call("/api/review/approve", { ...p, reviewer: "reviewer" }, 409);
  const current = await propose();
  await f.call("/api/review/approve", { ...current, reviewer: "reviewer" });
  for (let i = 0; i < 100; i++) {
    const id = "unit-" + i;
    const eligible = evaluate(initial, { id }).share_prompt_variant.experiment;
    const d = (await f.runtime.app.evaluate(id)).decisions.share_prompt_variant;
    assert.equal(d.variant, eligible ? "test" : "control");
    assert.equal(d.experiment, undefined);
  }
  assert.equal(fastPath.rules?.[0].serveVariation, "on");
  assert.equal(
    evaluate(initial, { id: "x", attributes: { maintenance: true } })
      .pause_checkout.value,
    true,
  );
});
it("partitions episodes, escapes spreadsheet formulas and executes the ordered funnel", async () => {
  await using f = await local();
  const { rows, dataAt } = f.runtime.data;
  const filter = "tag=habits&tag=practice";
  const result = explore(rows, new URLSearchParams(filter), dataAt);
  assert.equal(result.matching.episodes, 2);
  assert.equal(result.remaining.episodes, 14);
  assert(result.matching.starts > 0 && result.remaining.starts > 0);
  assert.match(result.svg, /<svg/);
  assert.equal(result.week.length, 7);
  const any = explore(rows, new URLSearchParams(filter + "&mode=OR"), dataAt);
  assert(any.matching.episodes > result.matching.episodes);
  const narrow = explore(
    rows,
    new URLSearchParams(
      filter + "&format=Lesson&topic=Focus&access=Free&max=800",
    ),
    dataAt,
  );
  assert.equal(narrow.episodes.length, 1);
  narrow.episodes[0].title = '=SUM("1")';
  assert(csv(narrow).includes(`"'=SUM(""1"")"`));
  const file = await f.send("/api/explorer.csv?" + filter);
  assert.equal((await file.text()).split("\r\n").length, 3);
  const funnel = conversion(rows, dataAt);
  assert.deepEqual(
    funnel.points.map((p) => p.value),
    [93, 81, 9],
  );
  for (const p of funnel.points) assert(funnel.basin.includes(p.label));
});
it("checks HMAC scope, expiry, revocation, stale and incomplete coverage, and delivery retries", async () => {
  await using f = await local();
  const issue = async () =>
    (await f.call<{ url: string }>("/api/embed/grant", {})).url;
  const url = await issue();
  const html = await (await f.send(url)).text();
  assert.match(html, /<svg/);
  assert.doesNotMatch(html, /<script/i);
  assert.equal(
    (await f.send(url.replace("Deep%20Work", "Field%20Notes"))).status,
    403,
  );
  assert.equal(
    (await f.send(url.replace("signature=", "signature=x"))).status,
    403,
  );
  for (const path of ["/api/digest", "/api/alert"]) {
    assert.equal((await f.call(path, {})).status, "sent");
    assert.equal((await f.call(path, {})).status, "duplicate");
  }
  assert.equal(f.runtime.reports.outbox.messages.size, 2);
  const data = f.runtime.data;
  delete data.coverage["2026-03-08"];
  assert.equal((await f.send(url)).status, 503);
  data.coverage["2026-03-08"] = "complete";
  data.dataAt -= 1200001;
  assert.equal((await f.send(url)).status, 503);
  await f.call("/api/embed/revoke", {});
  assert.equal((await f.send(url)).status, 403);
  const valid = await issue();
  f.advance(300000);
  assert.equal((await f.send(valid)).status, 403);
});
it("counts unique listeners across both Chicago daylight saving transitions", async () => {
  for (const [start, end] of [
    ["2026-03-08T06:00Z", "2026-03-09T05:00Z"],
    ["2026-11-01T05:00Z", "2026-11-02T06:00Z"],
  ]) {
    const now = Date.parse(end),
      first = Date.parse(start);
    const data = snapshot(
      [first - 1, first, now - 1, now - 1, now].map((at, i) => ({
        at,
        listener: String(i === 3 ? 2 : i),
        episode: "ep-1",
        name: "EpisodeStarted",
      })),
      now,
    );
    assert.equal(calendar(now).dates.length, 7);
    const c = await creator(data, () => now);
    const report = await c.embed("Deep Work", await c.issue("Deep Work"));
    assert(report.status === "ok");
    assert.deepEqual(
      report.value.slice(-2).map((r) => r.value),
      [1, 2],
    );
  }
});
it("hosts a schema-checked MCP report and terminally erases the operational subject", async () => {
  await using f = await local();
  assert.throws(
    () =>
      checkToolSchemaDrift(S.Array(S.Struct({ email: S.String })), ["value"]),
    /email/,
  );
  assert.match(await callTool(f.send), /SubscriptionActivated/);
  await f.sdk.capture("UpgradeModalInteracted", { episode: "ep-2" });
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await f.call("/api/erase", {})).stage,
      "operationally_purged",
    );
  const state = await f.runtime.ops("Free");
  assert(state.shredded);
  assert.deepEqual(state.cohorts, []);
  assert.equal((await f.call("/_product/session")).session, "");
  assert.equal((await f.send("/_product/console")).status, 200);
});
it("renders and switches the Effect UI views and opens the upgrade modal", async () => {
  await using f = await local();
  const ops = await f.runtime.ops("Free");
  const data = JSON.stringify({
    boot: await f.call("/api/bootstrap"),
    ops,
    flags: ops.decisions,
    studio: await f.call("/api/studio"),
    explorer: await f.call("/api/explorer"),
    follow: "standard-share",
  });
  Effect.gen(function* () {
    const scene = yield* HtmlScene.make(Cadence, { selected: "ep-1" });
    const button = (name: string) => HtmlLocator.role("button", { name });
    scene
      .expectExact(
        Run.make({ action: "init", value: "", episode: "ep-1", query: "" }),
      )
      .resolve(Run, Msg.Done({ data, notice: "", link: "" }));
    scene
      .click(button("Growth studio"))
      .expect(HtmlLocator.role("heading", { name: "Conversion funnel" }))
      .toHaveText("Conversion funnel");
    scene
      .click(button("Live ops"))
      .expect(button("Run traffic burst"))
      .toHaveText("Run traffic burst");
    scene
      .click(button("Listen"))
      .expect(button("Finish episode"))
      .toHaveText("Finish episode");
    scene
      .click(button("▣ Pro · ep-2"))
      .expectExact(
        Run.make({
          action: "locked",
          value: "ep-2",
          episode: "ep-2",
          query: "",
        }),
      )
      .resolve(Run, Msg.Done({ data, notice: "", link: "" }));
    scene
      .click(button("Show my upgrade offer"))
      .expectExact(
        Run.make({ action: "interact", value: "", episode: "ep-2", query: "" }),
      )
      .resolve(
        Run,
        Msg.Done({
          data: JSON.stringify({
            ...JSON.parse(data),
            follow: "tailored-upgrade",
          }),
          notice: "",
          link: "",
        }),
      );
    scene.expect(button("Activate Pro")).toHaveText("Activate Pro");
  }).pipe(Effect.scoped, Effect.runSync);
});

it("rejects stale consent epochs, cross-origin calls and malformed mutations", async () => {
  await using f = await local();
  const { session, revision } = await f.call<{
    session: string;
    revision: number;
  }>("/_product/session");
  await f.call("/_product/consent", { permission: "withdraw", revision });
  await f.call("/_product/consent", { permission: "grant", revision }, 409);
  await f.call("/_product/consent", {
    permission: "grant",
    revision: revision + 1,
  });
  const stale = await f.send("/_product/e", {
    method: "POST",
    headers: { "x-product-session": session },
    body: JSON.stringify({
      name: "PageViewed",
      uuid: "old",
      at: 0,
      properties: { path: "/" },
    }),
  });
  assert.equal(stale.status, 403);
  const foreign = await f.runtime.fetch(
    new Request("http://localhost/_product/mcp", {
      method: "POST",
      headers: { origin: "https://other.invalid" },
    }),
  );
  assert.equal(foreign.status, 403);
  assert.equal(
    (await f.send("/api/erase", { method: "POST", body: "{" })).status,
    400,
  );
  assert.equal((await f.runtime.ops("Free")).stage, "active");
});
