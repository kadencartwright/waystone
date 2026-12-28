import { sha256 } from "@noble/hashes/sha2.js";
import { utf8ToBytes } from "@noble/hashes/utils.js";
import type { Flag } from "./Flags.ts";
import { rolloutMetricCatalog, selectMeasurementPlan } from "./MetricContract.ts";

export const rolloutStages = ["off", "employee", "team", "5%", "25%", "100%"] as const;
export type RolloutStage = (typeof rolloutStages)[number];
export type RolloutPolicy = {
  readonly flag: string;
  /** A release digest unique to this flag within a project. */
  readonly revision: string;
  readonly generation: number;
  /** Resolve staff membership from trusted server data only. */
  readonly audience: (subject: string) => "employee" | "team" | "sample";
  /** Check the telemetry path, including the freshness of the gateway heartbeat. */
  readonly healthy: () => Promise<boolean>;
};
export type RolloutToken = {
  revision: string;
  generation: number;
  version: number;
};
export type RolloutState = RolloutToken & { stage: RolloutStage };

export const rolloutPlan = selectMeasurementPlan(
  rolloutMetricCatalog,
  ["visitors", "sampled", "errors", "slow"],
  { id: "staged-rollout", subject: "browser" },
);

export const rolloutGates = {
  off: { minimum: 0, percent: 0 },
  employee: { minimum: 1, percent: 0 },
  team: { minimum: 2, percent: 0 },
  "5%": { minimum: 3, percent: 5 },
  "25%": { minimum: 3, percent: 25 },
  "100%": { minimum: 0, percent: 100 },
} as const;

export function rolloutAssignment(policy: RolloutPolicy, state: RolloutState, visitor: string) {
  const role = policy.audience(visitor);
  const staff = role === "employee" || role === "team";
  // Keep the same draw as traffic expands. A stage change resets evidence, never buckets.
  const bytes = sha256(
    utf8ToBytes(JSON.stringify([policy.flag, state.revision, state.generation, visitor])),
  );
  const bucket = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0) / 2 ** 32;
  const enabled =
    state.stage !== "off" &&
    (role === "employee" ||
      (role === "team" && state.stage !== "employee") ||
      (role === "sample" && bucket < rolloutGates[state.stage].percent / 100));
  return {
    revision: state.revision,
    generation: state.generation,
    version: state.version,
    stage: state.stage,
    visitor,
    audience: staff ? "staff" : "sample",
    variant: enabled ? "candidate" : "control",
  } as const;
}

/** Evaluate the gate before resolving prerequisites, including when only a dependent flag was requested. */
export function rolloutFlag(key: string, enabled = false): Flag {
  return {
    key,
    enabled,
    fallback: "control",
    variants: [
      { key: "control", weight: 0, value: false },
      { key: "candidate", weight: 10000, value: true },
    ],
    rules: [
      { name: "stage", when: { path: "id", op: "exists", value: true }, variant: "candidate" },
    ],
  };
}
