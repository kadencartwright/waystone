import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { load } from "./load.ts";
import { scenarios } from "./scenarios.ts";
import { ui } from "./ui.ts";
import { handoff, warehouse } from "./warehouse.ts";

const { values } = parseArgs({
  args: process.argv.slice(2),
  strict: true,
  options: {
    full: { type: "boolean" },
    paced: { type: "boolean" },
    iceberg: { type: "boolean" },
    keep: { type: "boolean" },
  },
});
const { full = false, paced = false, iceberg = false, keep = false } = values;
const base = fileURLToPath(new URL("../.local/sim/", import.meta.url));
mkdirSync(base, { recursive: true });
const directory = mkdtempSync(base + (full ? "full-" : "quick-"));
console.log("Local only · " + directory);
const start = performance.now();
async function save(name: string, value: unknown) {
  await Bun.write(
    directory + "/" + name + ".json",
    JSON.stringify(value, null, 2) + "\n",
  );
}
try {
  console.log("Testing consent, retries, expiry and delayed commits");
  const tests = await scenarios(full);
  await save("scenarios", tests);
  const direct = iceberg ? await handoff(directory) : undefined;
  if (direct) await save("handoff", direct);
  console.log("Checking the listener flow with Effect HTML");
  const uiMs = await ui(full ? 100 : 3);
  await save("ui", uiMs);
  console.log("Measuring telemetry and audience-heavy traffic");
  const controls = [];
  for (const matchingPercent of [0, 25, 100]) {
    const result = await load({ full, paced: false, matchingPercent });
    controls.push(result);
    console.log(
      `  ${matchingPercent}% match · ${result.logical} browser events · ${result.writes} SQLite changes`,
    );
  }
  await save("controls", controls);
  if (full) console.log("Simulating one hour with a report every minute");
  const hour = full
    ? await load({ full, paced: false, hour: true })
    : undefined;
  if (hour) await save("hour", hour);
  console.log(`Mixed sessions · ${paced ? "paced" : "accelerated"}`);
  const mixed = await load({
    full,
    paced,
    exportTo: iceberg || keep ? directory : undefined,
  });
  await save("load", mixed);
  console.log(
    `  ${mixed.distinctIds} logical events · ${mixed.retries} extra copies reconciled`,
  );
  const history = iceberg ? await warehouse(directory, mixed, full) : undefined;
  const findings = [];
  if (paced)
    for (const stage of mixed.stages)
      if (stage.lateWaves)
        findings.push(
          `${stage.targetRate}/s · ${stage.lateWaves} of ${stage.dispatchMs.n} waves started more than one interval late`,
        );
  if (tests.offline.overflow)
    findings.push("Offline queue overflow beyond 256 attempts");
  for (const c of tests.traffic)
    if (c.depths.at(-1)! > c.depths[0])
      findings.push(
        `Backlog grows at ${c.rate}/s with ${c.pageSize}-row checkpoints`,
      );
  for (const r of history ?? []) {
    if (r.funnelError)
      findings.push(
        `Original funnel at ${r.history} historical events failed · ${r.funnelError}`,
      );
    if (r.funnelSeconds > 25)
      findings.push(
        `Original funnel exceeded 25 seconds at ${r.history} events`,
      );
  }
  await save("results", {
    full,
    paced,
    iceberg,
    bun: Bun.version,
    elapsedSeconds: (performance.now() - start) / 1000,
    tests,
    direct,
    uiMs,
    controls,
    hour,
    mixed,
    history,
    findings,
  });
  const template = await Bun.file(
    new URL("./report.html", import.meta.url),
  ).text();
  const data = await Bun.file(directory + "/results.json").text();
  await Bun.write(
    directory + "/report.html",
    template.replace("__EVIDENCE__", () => data.replaceAll("<", "\\u003c")),
  );
  console.log("Verified expected state and counts. Capacity findings:");
  for (const item of findings) console.log("  " + item);
  console.log(directory + "/report.html");
} finally {
  if (!keep)
    for (const name of ["events_v1", "changes_v1"])
      rmSync(directory + "/" + name + ".ndjson", { force: true });
}
