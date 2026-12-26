import assert from "node:assert/strict";
import { assets } from "@waystone/alchemy-product/Cloudflare/Stack";
import worker from "../src/Worker.ts";

import { it } from "@alchemy.run/test";
import { volume, recovery, identity, erasure, reports } from "./scenarios.ts";

it(
  "sends 1,000 SDK views without operational writes and commits 50 server receipts with their events",
  volume,
);
it("recovers a lost wake and a post-send crash, then spends a day without scans", recovery);
it("links distinct namespaces, rolls back a competing claim and fences stale grants", identity);
it("resumes erasure, shreds sealed fields and refuses incomplete history proof", erasure);
it("serves only approved MCP counts and creates no idle explorer sockets", reports);

it("builds the first-party SDK and protects private routes before touching storage", async () => {
  const { directory } = await assets(".alchemy/product-assets");
  const bytes = await Bun.file(directory + "/_product/waymark.js").bytes();
  assert(Bun.gzipSync(bytes).length <= 1024);
  const env = { PRODUCT_PASSWORD: "local", LOCAL_LAKE: {} } as Parameters<typeof worker.fetch>[1];
  for (const route of ["console", "rpc", "mcp", "erase"]) {
    const response = await worker.fetch(new Request("https://docs.test/_product/" + route), env);
    assert.equal(response.status, 401);
  }
  const headers = { authorization: "Basic " + btoa("operator:local") };
  const page = await worker.fetch(
    new Request("https://docs.test/_product/console", { headers }),
    env,
  );
  assert.equal(page.status, 200);
  assert.match(await page.text(), /explorer.js/);
});
