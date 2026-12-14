// Compare reconciled bills for the same production workload. This command
// intentionally does not use any of the defaults or rates from cost.mjs.
import { readFileSync } from "node:fs";

const products = ["analytics", "flags", "studio"];
const counters = [
  "events",
  "flagRequests",
  "warehouseRows",
  "queryRuns",
  "insightRuns",
  "experimentExposures",
  "retentionDays",
];
const activities = [
  "platform",
  "capture",
  "evaluation",
  "warehouse",
  "refreshes",
  "queries",
  "insights",
  "retention",
  "recovery",
];
const check = (ok, message) => {
  if (!ok) throw new Error(message);
};
function fields(value, keys, label) {
  check(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).length === keys.length &&
      keys.every((k) => Object.hasOwn(value, k)),
    "Expected " + label + " fields " + keys.join(", "),
  );
}
function reference(value, label) {
  check(
    typeof value === "string" &&
      value.trim().length > 0 &&
      value === value.trim(),
    "Missing or invalid " + label,
  );
}
function amount(value, label) {
  check(Number.isSafeInteger(value) && value >= 0, "Invalid " + label);
  return value;
}
function date(day) {
  const time = Date.parse(day);
  check(
    typeof day === "string" &&
      /^\d{4}-\d{2}-\d{2}$/.test(day) &&
      Number.isFinite(time) &&
      new Date(time).toISOString().slice(0, 10) === day,
    "Expected a UTC billing date YYYY-MM-DD",
  );
  return time;
}

export function template() {
  const blank = (keys) => Object.fromEntries(keys.map((key) => [key, null]));
  const bill = (categories) => ({
    start: "",
    endExclusive: "",
    scope: "",
    usageRef: "",
    invoiceRef: "",
    usage: blank(counters),
    totalCents: null,
    charges: categories.map((category) => ({
      category,
      id: "",
      evidence: "",
      cents: blank(products),
    })),
  });
  return {
    posthog: bill(products),
    waystone: bill(activities),
    checks: {
      allocationRef: "",
      reconciliationRef: "",
      recoveryRef: "",
      reconciled: false,
      recovered: false,
    },
  };
}

function billTotals(bill, categories, label) {
  fields(
    bill,
    [
      "start",
      "endExclusive",
      "scope",
      "usageRef",
      "invoiceRef",
      "usage",
      "totalCents",
      "charges",
    ],
    label,
  );
  check(date(bill.start) < date(bill.endExclusive), "Empty billing period");
  for (const key of ["scope", "usageRef", "invoiceRef"])
    reference(bill[key], label + " " + key);
  fields(bill.usage, counters, label + " usage");
  for (const counter of counters)
    check(amount(bill.usage[counter], counter) > 0, "No measured " + counter);
  check(
    amount(bill.totalCents, label + " invoice") > 0,
    "No paid " + label + " invoice",
  );
  check(Array.isArray(bill.charges), "Supply " + label + " charges");
  const missing = new Set(categories);
  const seen = new Set();
  const totals = { analytics: 0, flags: 0, studio: 0, combined: 0 };
  for (const line of bill.charges) {
    fields(line, ["id", "category", "evidence", "cents"], label + " charge");
    reference(line.id, label + " charge ID");
    check(!seen.has(line.id), "Duplicate " + label + " charge ID");
    seen.add(line.id);
    check(categories.includes(line.category), "Unknown " + label + " activity");
    missing.delete(line.category);
    reference(line.evidence, label + " charge evidence");
    fields(line.cents, products, label + " allocations");
    for (const product of products) {
      const cents = amount(
        line.cents[product],
        label + " " + product + " cents",
      );
      const owner =
        label === "posthog"
          ? line.category
          : {
              capture: "analytics",
              evaluation: "flags",
              warehouse: "studio",
              refreshes: "studio",
              queries: "studio",
              insights: "studio",
            }[line.category];
      check(
        !owner || owner === product || !cents,
        "Misallocated " + label + " " + line.category,
      );
      totals[product] += cents;
      totals.combined += cents;
    }
  }
  check(
    !missing.size,
    "Missing " + label + " evidence for " + [...missing].join(", "),
  );
  check(
    totals.combined === bill.totalCents,
    label + " allocations do not reconcile to the invoice",
  );
  return totals;
}

/** A pass applies only to the supplied period and audited allocations. */
export function compareCosts(input) {
  fields(input, ["posthog", "waystone", "checks"], "comparison");
  const { posthog, waystone, checks } = input;
  const baseline = billTotals(posthog, products, "posthog");
  const measured = billTotals(waystone, activities, "waystone");
  for (const key of ["start", "endExclusive", "scope"])
    check(posthog[key] === waystone[key], "Unmatched " + key);
  for (const key of counters)
    check(posthog.usage[key] === waystone.usage[key], "Unmatched " + key);
  fields(
    checks,
    [
      "allocationRef",
      "reconciliationRef",
      "recoveryRef",
      "reconciled",
      "recovered",
    ],
    "checks",
  );
  for (const key of ["allocationRef", "reconciliationRef", "recoveryRef"])
    reference(checks[key], key);
  check(
    checks.reconciled === true,
    "Reconcile shadow outputs and drain outstanding work",
  );
  check(checks.recovered === true, "Verify recovery under the measured load");
  const targets = {};
  for (const product of ["analytics", "flags", "combined"]) {
    const posthogCents = baseline[product];
    const waystoneCents = measured[product];
    const budgetCents = Math.floor(posthogCents / 10);
    targets[product] = {
      posthogCents,
      waystoneCents,
      budgetCents,
      ratio: waystoneCents ? posthogCents / waystoneCents : null,
      meetsTarget: posthogCents > 0 && waystoneCents <= budgetCents,
    };
  }
  return {
    start: posthog.start,
    endExclusive: posthog.endExclusive,
    usage: posthog.usage,
    studio: { posthogCents: baseline.studio, waystoneCents: measured.studio },
    targets,
    meetsAllTargets: Object.values(targets).every(
      (target) => target.meetsTarget,
    ),
  };
}

if (import.meta.main) {
  try {
    const args = process.argv.slice(2);
    const usage =
      "node scripts/cost-acceptance.mjs <evidence.json> | --template";
    if (args.length !== 1) throw new Error(usage);
    if (args[0] === "--help") console.log(usage);
    else if (args[0] === "--template")
      console.log(JSON.stringify(template(), null, 2));
    else {
      const comparison = compareCosts(
        JSON.parse(readFileSync(args[0], "utf8")),
      );
      console.log(JSON.stringify(comparison, null, 2));
      if (!comparison.meetsAllTargets) process.exitCode = 2;
    }
  } catch (error) {
    console.error(
      error instanceof SyntaxError ? "Invalid evidence JSON" : error.message,
    );
    process.exitCode = 1;
  }
}
