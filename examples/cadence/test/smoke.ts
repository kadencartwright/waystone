import assert from "node:assert/strict";
import { callTool } from "../src/ui/mcp.ts";
import { local } from "./local.ts";

await using f = await local();
const { runtime, send, call, sdk } = f;
const listeners = new Set(runtime.data.rows.map((r) => r.listener)).size;
assert.equal(listeners, 120);
assert(runtime.data.rows.length >= 1500);
const index = await (await send("/")).text();
assert.match(index, /id="app"/, "Run pnpm build first");
for (const match of index.matchAll(/(?:href|src)="(\/assets\/[^"]+)"/g))
  assert.equal((await send(match[1])).status, 200);
assert.equal((await send("/assets/ep-1.mp3")).status, 200);
assert.equal((await call<unknown[]>("/api/episodes")).length, 16);
for (const persona of ["Anonymous", "Pro", "Org Owner", "Free"]) {
  await call("/api/persona", { persona });
  sdk.reset();
  await sdk.connect();
  await sdk.flags();
  assert.equal((await call("/api/bootstrap")).subject, persona);
  assert.equal(sdk.flag("team_invites", false), persona === "Org Owner");
}
const episode = { episode: "ep-2" };
for (const name of [
  "LockedEpisodeClicked",
  "UpgradeModalOpened",
  "UpgradeModalInteracted",
])
  await sdk.capture(name, episode);
assert.equal(sdk.flag("post_episode_experience", ""), "tailored-upgrade");
const flags = await sdk.flags();
await sdk.capture("SharePromptRendered", {
  ...episode,
  variant: flags.share_prompt_variant.variant,
});
await sdk.capture("ShareLinkCreated", episode);
await call("/api/subscription", {});
await sdk.flags();
assert.equal(sdk.flag("offline_downloads", false), true);
const report = await call<{ matching: { episodes: number } }>(
  "/api/explorer?tag=practice&tag=habits",
);
assert.equal(report.matching.episodes, 2);
assert.match(
  await (await send("/api/explorer.csv?tag=habits")).text(),
  /attention reset/,
);
const studio = await call<{ funnel: { points: { value: number }[] } }>(
  "/api/studio",
);
const proposal = await call<{ pending: object }>("/api/review/propose", {
  winner: "test-2",
});
await call("/api/review/approve", {
  ...proposal.pending,
  reviewer: "reviewer",
});
const grant = await call<{ url: string }>("/api/embed/grant", {});
assert.match(await (await send(grant.url)).text(), /<svg/);
await call("/api/digest", {});
await call("/api/alert", {});
assert.deepEqual(await call("/api/simulate", {}), { rows: 100, writes: 0 });
assert.match(await callTool(send), /LockedEpisodeClicked/);
assert.equal((await send("/_product/console")).status, 200);
assert((await call<unknown[]>("/api/recent")).length > 0);
for (const permission of ["withdraw", "grant"]) {
  const { revision } = await call("/_product/session");
  await call("/_product/consent", { revision, permission });
  assert.equal(
    Boolean((await call("/_product/session")).session),
    permission === "grant",
  );
}
assert.equal((await call("/api/erase", {})).stage, "operationally_purged");
assert.equal((await call("/api/ops")).shredded, true);
console.log(
  `Cadence OK · ${listeners} listeners · ${runtime.data.rows.length} events · funnel ${studio.funnel.points.map((p) => p.value).join(" → ")} · 100 rows / 0 D1 writes · review, embed, delivery, MCP and erasure passed`,
);
