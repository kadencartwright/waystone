import assert from "node:assert/strict";
import { BasinProviderLocal } from "@alchemy.run/cloudflare/Basin/Local";
import { statement } from "@alchemy.run/cloudflare/D1/AppendOutbox";
import { it } from "@alchemy.run/test";
import { mount, mountOtlp } from "../src/Cloudflare/Mount.ts";
import { ProductCoordinator } from "../src/Cloudflare/ProductCoordinator.ts";
import { schemas } from "../src/Contracts.ts";
import { localDatabase } from "../src/Local.ts";
import { rolloutOtlpPolicy } from "../src/Otlp.ts";
import { rolloutAssignment, type RolloutPolicy, type RolloutStage } from "../src/Rollouts.ts";

const flag = "checkout";
const employee = "a".repeat(32);
const teammate = "b".repeat(32);
const scope = { project: "web", tenant: "local" };
const origin = "https://app.example";
const policy: RolloutPolicy = {
  flag,
  generation: 1,
  revision: "d".repeat(64),
  audience: (id) => (id === employee ? "employee" : id === teammate ? "team" : "sample"),
  healthy: async () => true,
};
function fixture() {
  const db = localDatabase();
  const lake = BasinProviderLocal({ schemas });
  const start = (p = policy, tenant = "local") =>
    ProductCoordinator(
      db,
      { ...scope, tenant },
      lake,
      { arm: async () => {}, wake: async () => {} },
      "repairSweep",
      () => 1700000000000,
      undefined,
      { rollouts: [p] },
    );
  const app = start();
  const r = app.rollouts;
  const change = async (target: RolloutStage) =>
    r.change(flag, await r.snapshot(flag), target, "operator");
  let n = 0;
  const event = async (subject: string, extra = {}, name = "rollout_exposure") => {
    if (!(await app.consent(subject))) await app.permission(subject, 0, "grant");
    return {
      source: "server" as const,
      name,
      subject,
      uuid: "span-" + ++n,
      at: 1700000000000,
      properties: { ...(await r.assign(flag, subject)), error: false, durationMs: 20, ...extra },
    };
  };
  return {
    app,
    r,
    db,
    start,
    change,
    event,
    close() {
      lake.close();
      db.close();
    },
  };
}

it("isolates every stage, deduplicates exposure, and gates both public ramps on non-staff visitors", async () => {
  const f = fixture();
  const { app, r, event, change } = f;
  try {
    const enabled = async (id: string) => (await app.evaluate(id)).decisions[flag].value;
    assert.equal(await enabled(employee), false);
    await assert.rejects(change("team"), /Unsafe/);
    await change("employee");
    assert.equal(await enabled(employee), true);
    assert.equal(await enabled(teammate), false);
    const old = await event(employee);
    await app.capture({ ...old, source: "browser" });
    await app.capture(await event(teammate, { variant: "candidate" }));
    await app.capture(await event(employee, {}, "rollout_request"));
    assert.equal((await r.snapshot(flag)).credited, 0);
    await app.capture(old);
    await change("team");
    assert.equal(await enabled(teammate), true);
    await app.capture({ ...old, uuid: "late", properties: { ...old.properties, error: true } });
    assert.equal((await r.snapshot(flag)).credited, 0);
    const e = await event(employee);
    await app.capture(e);
    await app.capture(e);
    await app.capture(await event(employee));
    await assert.rejects(change("5%"), /Unsafe/);
    await app.capture(await event(teammate));
    await app.permission(teammate, 1, "withdraw");
    await assert.rejects(change("5%"), /Unsafe/);
    await app.permission(teammate, 2, "grant");
    await app.capture(await event(teammate));
    const five = await change("5%");
    const publicIds = Array.from({ length: 1000 }, (_, i) => (i + 1).toString(16).padStart(32, "0"))
      .filter((id) => rolloutAssignment(policy, five, id).variant === "candidate")
      .slice(0, 3);
    assert.equal(publicIds.length, 3);
    for (const stage of ["25%", "100%"] as const) {
      await app.capture(await event(employee));
      await app.capture(await event(teammate, { audience: "sample" }));
      assert.equal((await r.status(flag)).credited, 0);
      for (const id of publicIds) {
        assert.equal(await enabled(id), true);
        await app.capture(await event(id));
      }
      assert.equal((await r.status(flag)).nextStage, stage);
      await change(stage);
    }
    assert.equal(await enabled("anyone"), true);
    assert.equal((await r.status(flag)).nextStage, null);
    await app.capture(await event(employee, { error: true }, "rollout_request"));
    assert.equal(await enabled(employee), false);
    assert.deepEqual(
      (await r.history(flag)).map((x) => x.stage),
      ["off", "100%", "25%", "5%", "team", "employee"],
    );
  } finally {
    f.close();
  }
});

it("stops on candidate latency at the inclusive OTLP threshold, even after a restart", async () => {
  const f = fixture();
  try {
    await f.change("employee");
    await f.app.capture(await f.event(teammate, { error: true, durationMs: 5000 }));
    const a = await f.r.assign(flag, employee);
    assert.equal(a.stage, "employee");
    await f.app.permission(employee, 0, "grant");
    const post = mountOtlp(rolloutOtlpPolicy(), f.start());
    const send = (ms: number) =>
      post(
        new Request(origin + "/v1/traces", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            resourceSpans: [
              {
                resource: {
                  attributes: [{ key: "service.name", value: { stringValue: "workshop-rollout" } }],
                },
                scopeSpans: [
                  {
                    spans: [
                      {
                        traceId: "1".repeat(32),
                        spanId: String(ms).padStart(16, "1"),
                        name: "request",
                        startTimeUnixNano: "1700000000000000000",
                        endTimeUnixNano: String(1700000000000 + ms) + "000000",
                        attributes: Object.entries(a).map(([key, v]) => ({
                          key,
                          value: { stringValue: String(v) },
                        })),
                      },
                    ],
                  },
                ],
              },
            ],
          }),
        }),
      );
    assert.equal((await send(1999)).status, 200);
    assert.equal((await f.r.snapshot(flag)).stage, "employee");
    assert.equal((await send(2000)).status, 200);
    assert.equal((await send(2000)).status, 200);
    assert.equal((await f.r.snapshot(flag)).stage, "off");
    const history = await f.r.history(flag);
    assert.equal(history.length, 2);
    assert.equal(history[0].actor, "guard");
    assert.equal(history[0].reason, "Candidate slow");
  } finally {
    f.close();
  }
});

it("rejects concurrent advances, stale commands, and stale deployments across scopes", async () => {
  const f = fixture();
  try {
    const initial = await f.r.snapshot(flag);
    const attempts = await Promise.allSettled(
      ["one", "two"].map((actor) => f.r.change(flag, initial, "employee", actor)),
    );
    assert.equal(attempts.filter((x) => x.status === "fulfilled").length, 1);
    assert.equal((await f.start(policy, "other").rollouts.snapshot(flag)).stage, "off");
    const old = await f.r.snapshot(flag);
    const next = f.start({ ...policy, generation: 2, revision: "e".repeat(64) }).rollouts;
    assert.equal((await next.snapshot(flag)).stage, "off");
    await next.change(flag, await next.snapshot(flag), "employee", "user");
    await assert.rejects(f.r.change(flag, old, "off", "user"), /Stale/);
    assert.equal((await f.r.assign(flag, employee)).variant, "control");
    assert.equal((await next.snapshot(flag)).stage, "employee");
  } finally {
    f.close();
  }
});

it("guards operator commands, stops without analytics, and fails closed on a failed health probe", async () => {
  const f = fixture();
  try {
    let probes = 0;
    const app = f.start({
      ...policy,
      healthy: async () => {
        probes++;
        throw Error("offline");
      },
    });
    const call = (operator: boolean, data: unknown, from = origin) =>
      mount(
        { ...scope, events: [] },
        app,
        new Request(origin + "/_product/rollouts/" + flag, {
          method: "POST",
          headers: { origin: from },
          body: JSON.stringify(data),
        }),
        { subject: "operator", operator },
      );
    const active = await f.change("employee");
    const stop = { ...active, target: "off" };
    assert.equal((await call(false, stop)).status, 403);
    assert.equal((await call(true, stop, "https://other.example")).status, 403);
    assert.equal((await call(true, stop)).status, 200);
    assert.equal(probes, 0);
    assert.equal((await call(true, stop)).status, 409);
    await f.change("employee");
    assert.equal((await app.rollouts.snapshot(flag)).stage, "employee");
    assert.equal((await app.evaluate(employee)).decisions[flag].value, false);
    assert.equal((await f.r.history(flag))[0].reason, "Telemetry unavailable");
    const off = await app.rollouts.status(flag);
    assert.equal(off.nextStage, null);
    await assert.rejects(app.rollouts.change(flag, off, "employee", "operator"), /Unsafe/);
  } finally {
    f.close();
  }
});

it("rolls back the receipt and trips a separate stop if telemetry cannot be recorded", async () => {
  const f = fixture();
  try {
    await f.change("employee");
    const exposure = await f.event(employee);
    await f.db.batch([
      statement(
        "CREATE TRIGGER outage BEFORE INSERT ON capture_receipts BEGIN SELECT RAISE(ABORT,'offline'); END",
      ),
    ]);
    await assert.rejects(f.app.capture(exposure), /offline/);
    assert.equal((await f.r.snapshot(flag)).stage, "off");
    assert.equal((await f.r.history(flag))[0].reason, "Telemetry unavailable");
  } finally {
    f.close();
  }
});

it("an in-flight probe cannot undo a stop or promote the restarted rollout", async () => {
  const f = fixture();
  try {
    const active = await f.change("employee");
    await f.app.capture(await f.event(employee));
    let begin!: () => void;
    const started = new Promise<void>((resolve) => {
      begin = resolve;
    });
    let finish!: (ok: boolean) => void;
    const release = new Promise<boolean>((resolve) => {
      finish = resolve;
    });
    const slow = f.start({
      ...policy,
      healthy: async () => {
        begin();
        return release;
      },
    });
    const promotion = slow.rollouts.change(flag, active, "team", "reviewer");
    await started;
    await f.change("off");
    const restarted = await f.change("employee");
    finish(true);
    await assert.rejects(promotion, /Unsafe|Stale/);
    assert.deepEqual(await f.r.snapshot(flag), restarted);
    assert.equal(restarted.credited, 0);
  } finally {
    f.close();
  }
});
