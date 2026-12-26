import assert from "node:assert/strict";
import { it } from "@alchemy.run/test";
import { ProductConsole } from "@waystone/alchemy-product/Console";
import { BillingApi } from "../src/Billing.model.ts";
import {
  dailyRevenue,
  days,
  invoices,
  snapshot,
  usage,
} from "../src/product.ts";
import { access, conversion } from "./smoke.ts";

it(
  "projects only plan and cents and counts one conversion across a retried order",
  conversion,
);
it(
  "isolates revenue and denies cross-tenant access before a warm cache lookup",
  access,
);

it("deduplicates Stripe deliveries and retains void tombstones", () => {
  const source = invoices();
  const object = { id: "in_1", tenantId: "A", amount_paid: 2400, day: days[0] };
  const send = (id: string, created: number, type = "invoice.paid") =>
    source.ingest({ id, created, type, data: { object } });
  assert.equal(send("evt1", 1), "applied");
  assert.equal(send("evt1", 1), "duplicate");
  assert.equal(send("evt3", 3, "invoice.voided"), "applied");
  assert.equal(send("evt2", 2), "stale");
  assert.equal(send("evt4", 3), "stale");
  assert.deepEqual(source.rows.get(object.id), {
    id: "in_1",
    version: 3,
    deleted: true,
  });
});

it("never charts missing, failed, stale or broken data as zero", async () => {
  for (const failure of ["missing", "failed", "stale", "broken", "empty"]) {
    const data = snapshot();
    const coverage = data.coverage.get("A")!;
    if (failure === "missing") delete coverage[days[1]];
    if (failure === "failed") coverage[days[1]] = "failed";
    if (failure === "stale") data.dataAt -= 61000;
    if (failure === "broken")
      data.source.rows.values = () => {
        throw Error("offline");
      };
    if (failure === "empty") data.source.rows.clear();
    const response = await usage(dailyRevenue(data), { tenantId: "A" }, "A");
    assert.equal(response.status, 503, failure);
    const body = (await response.json()) as Record<string, unknown>;
    assert.equal(body.status, "unavailable");
    assert.ok(!("value" in body || "svg" in body));
  }
});

it("exposes only RecentEvents to the private console", () => {
  assert.deepEqual(
    BillingApi.serves.map((s) => s.kind),
    ["Query"],
  );
  const ui = ProductConsole.from(BillingApi).ui;
  assert.ok(ui.RecentEvents);
  assert.ok(!("Pay" in ui));
});
