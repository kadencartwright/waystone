import assert from "node:assert/strict";
import { BasinProviderLocal } from "@alchemy.run/cloudflare/Basin/Local";
import { statement } from "@alchemy.run/cloudflare/D1/AppendOutbox";
import * as Domain from "@alchemy.run/domain";
import { it, expect } from "@alchemy.run/test";
import { localFaults } from "@alchemy.run/test/LocalFaults";
import * as S from "effect/Schema";
import { Audience } from "../src/Audiences.ts";
import { browser } from "../src/Browser.ts";
import { mount } from "../src/Cloudflare/Mount.ts";
import { ProductCoordinator } from "../src/Cloudflare/ProductCoordinator.ts";
import { Flag } from "../src/Flags.ts";
import { schemas, Identity, ProductEvent } from "../src/index.ts";
import { localDatabase } from "../src/Local.ts";

const { device, customer } = Identity.namespaces("device", "customer");
const scope = { project: "test", tenant: "acme" };
class OrderPaid extends Domain.Event("OrderPaid", {
  order: S.String,
  customer: S.String,
  amount: S.Int,
  secret: S.String,
}) {}
const paid = ProductEvent.from(OrderPaid, {
  allow: ["amount"],
  tenant: () => scope.tenant,
  subject: (e) => customer(e.customer),
  id: (e) => e.order,
});
const order = (n: number) =>
  paid(
    new OrderPaid({ order: String(n), customer: "42", amount: n + 1, secret: "private" }),
    1000 + n,
  );
const page = (n: number) => ({
  source: "browser" as const,
  name: "page_view",
  uuid: "pv" + n,
  at: n,
  subject: device("42"),
  properties: {},
});
function fixture(delay = 0, batchLimit?: number) {
  const clock = localFaults(Date.now()),
    db = localDatabase(),
    lake = BasinProviderLocal({ schemas, now: clock.now, delay });
  let wakes = 0;
  const alarm = {
    arm: async () => {
      wakes++;
    },
    wake: async () => {
      wakes++;
    },
  };
  const runtime = () =>
    ProductCoordinator(db, scope, lake, alarm, "repairSweep", clock.now, batchLimit);
  return {
    clock,
    db,
    lake,
    runtime,
    alarm,
    get wakes() {
      return wakes;
    },
    close() {
      lake.close();
      db.close();
    },
  };
}
it("bounds each drain by the coordinator batch limit on both lanes", async () => {
  const f = fixture(0, 2);
  try {
    const app = f.runtime();
    await app.permission(customer("42"), 0, "grant");
    for (let i = 0; i < 3; i++) await app.capture(order(i));
    await app.drain();
    assert.equal(await f.lake.head("events_v1"), "2");
    assert.equal(await f.lake.head("changes_v1"), "2");
    await app.drain();
    assert.equal(await f.lake.head("events_v1"), "3");
    assert.equal(await f.lake.head("changes_v1"), "4");
  } finally {
    f.close();
  }
});
it("routes 1,000 page views without D1 writes and projects 50 private orders", async () => {
  const f = fixture();
  try {
    const app = f.runtime();
    await app.permission(device("42"), 0, "grant");
    await app.permission(customer("42"), 0, "grant");
    await app.drain();
    const baseline = f.db.writes;
    for (let i = 0; i < 1000; i++) await app.capture(page(i));
    expect(f.db.writes).toBe(baseline);
    for (let i = 0; i < 50; i++) await app.capture(order(i));
    await app.drain();
    const rows = await app.recent();
    expect(rows.filter((r) => r.event === "OrderPaid").length).toBe(50);
    expect(JSON.stringify(rows).includes("private")).toBe(false);
    expect(await f.lake.head("events_v1")).toBe("1050");
    expect(await f.lake.head("changes_v1")).toBe("52");
    expect((await app.capture(order(0))).replay).toBe(true);
    await assert.rejects(app.capture({ ...order(0), properties: { amount: 3 } }), { status: 409 });
    await app.permission(customer("42"), 1, "withdraw");
    expect((await app.recent()).some((r) => r.event === "OrderPaid")).toBe(false);
    await assert.rejects(app.permission(customer("42"), 0, "grant"));
    await assert.rejects(app.capture(order(101)), { status: 403 });
  } finally {
    f.close();
  }
});
it("recovers a lost wake, a reset after send, and delayed visibility", async () => {
  const f = fixture(100);
  try {
    const app = f.runtime();
    await app.permission(customer("42"), 0, "grant");
    const lost = ProductCoordinator(
      f.db,
      scope,
      f.lake,
      {
        ...f.alarm,
        wake: async () => {
          throw new Error("reset");
        },
      },
      "repairSweep",
      f.clock.now,
    );
    await lost.capture(order(1));
    const before = f.wakes;
    await app.repair();
    expect(f.wakes).toBe(before + 1);
    f.clock.inject("reset");
    const crash = ProductCoordinator(
      f.db,
      scope,
      {
        ...f.lake,
        send: async (t, rows) => {
          await f.lake.send(t, rows);
          f.clock.checkpoint();
        },
      },
      f.alarm,
      "repairSweep",
      f.clock.now,
    );
    await assert.rejects(crash.drain(), /reset/);
    expect((await f.db.batch([statement("SELECT * FROM append_log")]))[0].length).toBe(3);
    for (let i = 0; i < 4; i++) {
      f.clock.advance(65000);
      await f.runtime().drain();
    }
    expect((await app.recent()).length).toBe(1);
    expect((await f.db.batch([statement("SELECT * FROM append_log")]))[0].length).toBe(0);
  } finally {
    f.close();
  }
});
it("links only verified identities and rejects competing owners atomically", async () => {
  const f = fixture();
  try {
    const app = f.runtime();
    for (const subject of [device("42"), customer("42"), customer("other")])
      await app.permission(subject, 0, "grant");
    await app.capture(page(2));
    await app.drain();
    expect((await app.recent())[0].person_id).toBe(device("42"));
    await app.capture(order(1), {
      member: device("42"),
      traits: { plan: { at: 1, op: "once", value: "pro" } },
    });
    await assert.rejects(
      app.capture({ ...order(2), subject: customer("other") }, { member: device("42") }),
      { status: 409 },
    );
    await app.drain();
    expect((await app.recent()).every((r) => r.person_id === customer("42"))).toBe(true);
    expect((await app.recent()).length).toBe(2);
    await app.permission(customer("42"), 1, "withdraw");
    await assert.rejects(app.capture(page(3)), { status: 403 });
    expect(await app.recent()).toEqual([]);
  } finally {
    f.close();
  }
});
it("keeps retry ids stable and drops queued payloads before a switch", async () => {
  const attempts: string[] = [];
  const client = browser(async (_, init) => {
    attempts.push(String(init?.body));
    return new Response(null, { status: 503 });
  });
  client.session("first");
  await client.capture("page_view", {});
  await client.flush();
  expect(attempts[0]).toBe(attempts[1]);
  client.withdraw();
  expect(client.size).toBe(0);
});

it("recovers a lost prompt wake on the pre-armed alarm without periodic work", async () => {
  const f = fixture();
  try {
    const alarms = new Set<number>();
    const app = () =>
      ProductCoordinator(
        f.db,
        scope,
        f.lake,
        {
          async arm(at) {
            alarms.add(at);
          },
          async wake() {
            throw new Error("prompt lost");
          },
        },
        "preArmedPermit",
        f.clock.now,
      );
    const subject = customer("42");
    await app().permission(subject, 0, "grant");
    await app().capture(order(7));
    assert.equal(alarms.size, 1);
    const [at] = alarms;
    alarms.clear();
    f.clock.advance(at - f.clock.now());
    const restart = ProductCoordinator(
      f.db,
      scope,
      f.lake,
      {
        async arm(t) {
          alarms.add(t);
        },
        async wake() {},
      },
      "preArmedPermit",
      f.clock.now,
    );
    await restart.repair();
    await restart.drain();
    assert.equal((await restart.recent()).length, 1);
    const scans = f.lake.scans;
    f.clock.advance(24 * 3600000);
    assert.equal(alarms.size, 0);
    assert.equal(f.lake.scans, scans);
    assert.equal((await f.db.batch([statement("SELECT * FROM append_log")]))[0].length, 0);
  } finally {
    f.close();
  }
});

it("separates consent purposes and makes an analytics erasure terminal", async () => {
  const f = fixture();
  try {
    const app = f.runtime(),
      subject = customer("42");
    await app.permission(subject, 0, "grant", "marketing");
    await assert.rejects(app.capture(order(1)), { status: 403 });
    await app.permission(subject, 0, "grant");
    await app.capture(order(1));
    await app.drain();
    assert.equal((await app.recent()).length, 1);
    await app.permission(subject, 1, "erase");
    await assert.rejects(app.permission(subject, 2, "grant"));
    assert.deepEqual(await app.recent(), []);
    assert.equal((await app.consent(subject, "marketing"))?.permission, "grant");
  } finally {
    f.close();
  }
});

it("single browser SDK streams telemetry 0-D1 to Iceberg while updating real-time flag cohorts", async () => {
  const f = fixture();
  try {
    const PageView = ProductEvent.browser("page_view", { path: S.String });
    const UpgradeModal = ProductEvent.browser("upgrade_modal_clicked", { plan: S.String });
    const BillingPaid = ProductEvent.server("billing_paid", {});
    const flags = Flag.plan({
      segments: {
        upgraders: {
          path: "attributes.audiences",
          op: "contains",
          value: "upgrade_interested@1",
        },
        verified: {
          path: "attributes.audiences",
          op: "contains",
          value: "billing_verified@1",
        },
      },
      flags: [
        Flag.define({
          key: "checkout_cta",
          enabled: true,
          browser: true,
          salt: "cta",
          fallback: "standard",
          variants: Flag.variants(
            { key: "standard", value: "standard", weight: 10000 },
            { key: "tailored", value: "upgrade-tailored", weight: 0 },
          ),
          rules: [{ name: "modal", when: { segment: "upgraders" }, variant: "tailored" }],
        }),
        Flag.define({
          key: "pro_badge",
          enabled: true,
          browser: true,
          salt: "badge",
          fallback: "off",
          variants: Flag.variants(
            { key: "off", value: false, weight: 10000 },
            { key: "on", value: true, weight: 0 },
          ),
          rules: [{ name: "paid", when: { segment: "verified" }, variant: "on" }],
        }),
      ],
    });
    const audiences = [
      { key: "upgrade_interested", ...Audience.atLeast(1, UpgradeModal).within(1) },
      {
        key: "billing_verified",
        ...Audience.atLeast(1, BillingPaid, { source: "server" }).within(1),
      },
    ];
    const settings = {
      ...scope,
      events: [PageView, UpgradeModal],
      flags,
      audiences,
    };
    const app = ProductCoordinator(
      f.db,
      scope,
      f.lake,
      f.alarm,
      "repairSweep",
      f.clock.now,
      undefined,
      { flags, audiences },
    );
    const subject = device("42");
    await app.permission(subject, 0, "grant");
    await app.drain();

    const session = { subject, operator: false };
    const sdk = browser((path, init) =>
      mount(
        settings,
        app,
        new Request("https://app.test" + path, {
          ...init,
          headers: { ...(init?.headers as Record<string, string>), origin: "https://app.test" },
        }),
        session,
      ),
    );

    const observed: string[] = [];
    sdk.onFlags((d) => observed.push(String(d.checkout_cta?.value ?? "")));
    await sdk.connect();
    await sdk.flags();
    assert.equal(sdk.flag("checkout_cta", "standard"), "standard");
    assert.equal(sdk.flag("pro_badge", false), false);

    // Ordinary high-volume browser telemetry still writes 0 rows to D1 and lands in Iceberg.
    const writesBeforePages = f.db.writes;
    for (let i = 0; i < 20; i++) await sdk.capture("page_view", { path: "/docs/" + i });
    assert.equal(f.db.writes, writesBeforePages);
    assert.equal(await f.lake.head("events_v1"), "20");

    // Browser event targeted by a rolling audience lands in Iceberg AND updates D1 + flags immediately.
    await sdk.capture("upgrade_modal_clicked", { plan: "pro" });
    assert.equal(await f.lake.head("events_v1"), "21");
    assert.equal(sdk.flag("checkout_cta", "standard"), "upgrade-tailored");
    assert.equal(observed.at(-1), "upgrade-tailored");

    // Re-fetching /_product/flags agrees, while server-restricted audience stays closed to browser.
    await sdk.flags();
    assert.equal(sdk.flag("checkout_cta", "standard"), "upgrade-tailored");
    assert.equal(sdk.flag("pro_badge", false), false);

    // Trusted server capture opens the server-restricted audience immediately.
    await app.capture({
      source: "server",
      name: BillingPaid.name,
      uuid: "srv-1",
      at: f.clock.now(),
      subject,
      properties: {},
    });
    await sdk.flags();
    assert.equal(sdk.flag("pro_badge", false), true);

    // Window expiry removes rolling membership with zero cleanup cron.
    f.clock.advance(3600001);
    await sdk.flags();
    assert.equal(sdk.flag("checkout_cta", "standard"), "standard");
    assert.equal(sdk.flag("pro_badge", false), false);
  } finally {
    f.close();
  }
});
