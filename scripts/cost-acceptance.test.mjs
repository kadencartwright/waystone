import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { compareCosts, template } from "./cost-acceptance.mjs";

// Purely synthetic ledger, normalized to exact 10x boundaries.
function fixture() {
  const input = template();
  for (const [name, bill] of [
    ["posthog", input.posthog],
    ["waystone", input.waystone],
  ]) {
    Object.assign(bill, {
      start: "2026-01-01",
      endExclusive: "2026-02-01",
      scope: "fixture",
      invoiceRef: name + "-invoice",
      usageRef: name + "-counters",
    });
    for (const key of Object.keys(bill.usage)) bill.usage[key] = 10;
    for (const line of bill.charges) {
      line.id = name + "-" + line.category;
      line.evidence = "synthetic";
      line.cents = { analytics: 0, flags: 0, studio: 0 };
      if (name === "posthog") line.cents[line.category] = 1000;
      else if (line.category === "platform")
        line.cents = { analytics: 5, flags: 5, studio: 5 };
      else if (line.category === "capture") line.cents.analytics = 95;
      else if (line.category === "evaluation") line.cents.flags = 95;
      else line.cents.studio = line.category === "warehouse" ? 20 : 15;
    }
    bill.totalCents = name === "posthog" ? 3000 : 300;
  }
  input.checks = {
    allocationRef: "allocation",
    reconciliationRef: "matched",
    recoveryRef: "drill",
    reconciled: true,
    recovered: true,
  };
  return input;
}

test("counts shared spend once and enforces all three targets at exact cent boundaries", () => {
  const result = compareCosts(fixture());
  assert.equal(result.meetsAllTargets, true);
  assert.equal(result.targets.analytics.ratio, 10);
  assert.equal(result.targets.flags.ratio, 10);
  assert.equal(result.targets.combined.waystoneCents, 300);
  assert.equal(result.studio.waystoneCents, 100);
  const expensive = fixture();
  expensive.waystone.charges.find((x) => x.category === "recovery").cents
    .studio++;
  expensive.waystone.totalCents++;
  const r = compareCosts(expensive);
  assert.equal(r.targets.analytics.meetsTarget, true);
  assert.equal(r.targets.flags.meetsTarget, true);
  assert.equal(r.targets.combined.meetsTarget, false);
  assert.equal(r.meetsAllTargets, false);
});

test("a passing combined target cannot conceal either failed product", () => {
  for (const product of ["analytics", "flags"]) {
    const input = fixture();
    const shared = input.waystone.charges[0].cents;
    shared.studio--;
    shared[product]++;
    const result = compareCosts(input);
    assert.equal(result.targets.combined.meetsTarget, true);
    assert.equal(result.targets[product].meetsTarget, false);
    assert.equal(result.meetsAllTargets, false);
  }
});

test("rejects omitted evidence, mismatched workloads, unverified recovery and duplicate charges", () => {
  assert.throws(() => compareCosts(template()));
  for (const change of [
    (x) => (x.waystone.start = "2026-01-02"),
    (x) => (x.posthog.start = "2025-02-29"),
    (x) => (x.posthog.scope = "different"),
    (x) => x.waystone.usage.queryRuns++,
    (x) => (x.waystone.usage.events = 0),
    (x) => delete x.waystone.usage.insightRuns,
    (x) => x.posthog.usage.flagRequests++,
    (x) => (x.checks.reconciled = false),
    (x) => (x.checks.recovered = false),
    (x) => (x.checks.allocationRef = ""),
    (x) => (x.posthog.invoiceRef = ""),
    (x) =>
      (x.waystone.charges.find((y) => y.category === "recovery").evidence = ""),
    (x) =>
      (x.waystone.charges.find((y) => y.category === "warehouse").category =
        "platform"),
    (x) => (x.waystone.charges[1].id = x.waystone.charges[0].id),
    (x) => (x.waystone.charges[1].cents.flags = 1),
    (x) => (x.waystone.charges[0].cents.flags = -1),
    (x) => (x.waystone.charges[0].cents.analytics = 0.01),
    (x) => x.waystone.totalCents++,
  ]) {
    const input = fixture();
    change(input);
    assert.throws(() => compareCosts(input));
  }
});

test("CLI distinguishes an incomplete ledger, failed target and measured pass", () => {
  const dir = mkdtempSync(join(tmpdir(), "waystone-cost-"));
  try {
    const path = join(dir, "evidence.json");
    const script = fileURLToPath(
      new URL("./cost-acceptance.mjs", import.meta.url),
    );
    const execute = (input) => {
      writeFileSync(path, JSON.stringify(input));
      return spawnSync(process.execPath, [script, path], { encoding: "utf8" });
    };
    assert.equal(execute(template()).status, 1);
    const input = fixture();
    const passed = execute(input);
    assert.equal(passed.status, 0);
    assert.equal(JSON.parse(passed.stdout).meetsAllTargets, true);
    input.waystone.charges[0].cents.flags++;
    input.waystone.totalCents++;
    const failed = execute(input);
    assert.equal(failed.status, 2);
    assert.equal(JSON.parse(failed.stdout).targets.flags.meetsTarget, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
