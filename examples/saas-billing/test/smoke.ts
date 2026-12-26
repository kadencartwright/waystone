import assert from "node:assert/strict";
import { Database } from "bun:sqlite";
import * as DateTime from "effect/DateTime";
import { Capture } from "@waystone/alchemy-product";
import { renderFunnelSvg } from "@waystone/alchemy-product/Charts";
import { Insight } from "@waystone/alchemy-product/Insights";
import { QueryCache } from "@waystone/alchemy-product/Warehouse";
import { Order, Pay } from "../src/Billing.model.ts";
import {
  customer,
  dailyRevenue,
  funnel,
  payment,
  product,
  snapshot,
  usage,
} from "../src/product.ts";

export function conversion() {
  const at = Date.parse("2026-06-01T12:00Z");
  const view = Capture.browser(
    product.settings.events,
    {
      name: "pricing_viewed",
      uuid: "view",
      at,
      properties: { plan: "pro" },
    },
    customer,
  );
  const command = new Pay({
    orderId: "ord_1",
    customerId: "42",
    tenantId: "A",
    plan: "pro",
    amountCents: 2400,
    billingNote: "private",
    cardLast4: "4242",
  });
  const options = { now: DateTime.makeUnsafe(at + 1000) };
  const result = Order.predict(false, command, options);
  assert.equal(result._tag, "Accepted");
  const retry = Order.predict(result.state, command, options);
  assert.equal(retry._tag, "Accepted");
  assert.equal(retry.events.length, 0);
  const paid = payment(result.events[0], at + 1000);
  assert.deepEqual(paid.properties, { plan: "pro", amountCents: 2400 });
  // @ts-expect-error Private fields are absent from the public type as well.
  assert.equal(paid.properties.billingNote, undefined);
  // @ts-expect-error Card digits stay in the domain.
  assert.equal(paid.properties.cardLast4, undefined);
  const spec = { ...funnel, asOf: at + 2000 };
  const db = new Database(":memory:");
  try {
    db.exec(
      "CREATE TABLE events(user_id TEXT,event TEXT,timestamp INTEGER,properties TEXT)",
    );
    for (const row of [view, paid])
      db.run("INSERT INTO events VALUES(?,?,?,?)", [
        row.subject,
        row.name,
        row.at,
        JSON.stringify(row.properties),
      ]);
    const basin = Insight.compile(spec, "basin");
    for (const name of funnel.events) assert.ok(basin.sql.includes(name));
    const points = db
      .query<{ label: string; value: number }, []>(
        Insight.compile(spec, "sqlite").sql,
      )
      .all();
    assert.deepEqual(
      points.map((p) => [p.label, p.value]),
      [
        ["pricing_viewed", 1],
        ["OrderPaid", 1],
      ],
    );
    assert.match(renderFunnelSvg(points), /<svg/);
  } finally {
    db.close();
  }
}

export async function access() {
  const cache = new QueryCache();
  const endpoint = dailyRevenue(snapshot(), cache);
  const response = await usage(endpoint, { tenantId: "A" }, "A");
  assert.equal(response.status, 200);
  const body = (await response.json()) as {
    value: { amountCents: number }[];
    svg: string;
  };
  assert.deepEqual(
    body.value.map((p) => p.amountCents),
    [2400, 4800, 7200],
  );
  assert.match(body.svg, /<svg.*Daily revenue \(USD\).*2026-06-01 · 24/);
  const before = cache.reads;
  assert.equal(before, 1);
  const denied = await usage(endpoint, { tenantId: "B" }, "A");
  assert.equal(denied.status, 403);
  assert.equal(cache.reads - before, 0);
  const own = await endpoint.read({ tenantId: "B" }, { tenantId: "B" });
  assert.equal(own.status, "ok");
  assert.equal(own.value[0].amountCents, 9900);
}

if (import.meta.main) {
  conversion();
  await access();
  console.log(
    "PASS pricing_viewed → OrderPaid · SQLite execution + Basin compilation · A revenue SVG · B denied with 0 cache reads",
  );
}
