import {
  statement as sql,
  type AtomicDatabase,
  type Statement,
} from "@alchemy.run/cloudflare/D1/AppendOutbox";
import type { InputEvent } from "../Events.ts";
import { validateConfig } from "../Flags.ts";
import { checkGuardrails, rolloutMetricCatalog } from "../MetricContract.ts";
import {
  rolloutGates,
  rolloutAssignment,
  rolloutFlag,
  rolloutPlan,
  rolloutStages,
  type RolloutPolicy,
  type RolloutStage,
  type RolloutState,
  type RolloutToken,
} from "../Rollouts.ts";

export class RolloutConflict extends Error {}

async function available(policy: RolloutPolicy) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return (
      (await Promise.race([
        policy.healthy(),
        new Promise<boolean>((resolve) => {
          timeout = setTimeout(() => resolve(false), 2000);
        }),
      ])) === true
    );
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

const same = (a: RolloutToken, b: RolloutToken) =>
  a.generation === b.generation && a.revision === b.revision && a.version === b.version;

export function RolloutStore(
  db: AtomicDatabase,
  scope: string,
  policies: readonly RolloutPolicy[],
  now: () => number,
) {
  const byFlag = new Map(policies.map((p) => [p.flag, p]));
  const byRevision = new Map(policies.map((p) => [p.revision, p]));
  if (byFlag.size !== policies.length || byRevision.size !== policies.length)
    throw Error("Duplicate rollout flag or revision");
  for (const p of policies) {
    validateConfig({ flags: [rolloutFlag(p.flag)], segments: {} });
    if (
      !/^[a-f0-9]{64}$/.test(p.revision) ||
      !Number.isSafeInteger(p.generation) ||
      p.generation < 1 ||
      p.generation > 9999999999
    )
      throw Error("Invalid rollout release");
  }
  function policy(flag: string) {
    const p = byFlag.get(flag);
    if (!p) throw new RolloutConflict("Unknown rollout");
    return p;
  }

  // The newest audit entry is the authoritative state. Never update it in place.
  const latest =
    "SELECT * FROM rollout_history WHERE scope=? AND flag=? ORDER BY generation DESC,version DESC LIMIT 1";
  const total = "SELECT count(*) AS credited FROM rollout_visitors WHERE scope=? AND flag=?";
  async function snapshot(flag: string) {
    const p = policy(flag);
    const [[row], [count]] = await db.batch([sql(latest, scope, flag), sql(total, scope, flag)]);
    const current = row && row.generation === p.generation && row.revision === p.revision;
    const stale = !!row && !current && Number(row.generation) >= p.generation;
    const stage = current ? (row.stage as RolloutStage) : "off";
    const version = current ? Number(row.version) : 0;
    const credited = current ? Number(count.credited) : 0;
    const { minimum, percent } = rolloutGates[stage];
    return {
      revision: p.revision,
      generation: p.generation,
      version,
      stage,
      stale,
      credited,
      minimum,
      metric: percent ? "sampled" : "visitors",
    };
  }

  function transition(
    flag: string,
    from: RolloutState,
    to: RolloutStage,
    actor: string,
    reason: string,
  ) {
    const { generation, revision, version, stage } = from;
    // Recheck the version AND the sample in the same D1 transaction as the audit write.
    const match =
      version === 0
        ? sql(
            "NOT EXISTS(SELECT 1 FROM rollout_history WHERE scope=? AND flag=? AND generation>=?)",
            scope,
            flag,
            generation,
          )
        : sql(
            `EXISTS(SELECT 1 FROM (${latest}) WHERE generation=? AND revision=? AND version=? AND stage=?)`,
            scope,
            flag,
            generation,
            revision,
            version,
            stage,
          );
    const minimum = to === "off" ? 0 : rolloutGates[stage].minimum;
    return [
      sql(
        `INSERT INTO rollout_history SELECT ?,?,?,?,?,?,?,?,? WHERE ${match.sql}
        AND (${total})>=? RETURNING version`,
        scope,
        flag,
        generation,
        version + 1,
        revision,
        to,
        actor,
        reason,
        now(),
        ...match.args,
        scope,
        flag,
        minimum,
      ),
      sql(
        `DELETE FROM rollout_visitors WHERE scope=? AND flag=? AND
        (generation,version) NOT IN (SELECT generation,version FROM (${latest}))`,
        scope,
        flag,
        scope,
        flag,
      ),
    ];
  }

  async function unavailable(flag: string, state: RolloutState) {
    if (state.stage !== "off")
      await db.batch(transition(flag, state, "off", "guard", "Telemetry unavailable"));
  }
  async function check(flag: string, before: RolloutState & { stale: boolean }) {
    const healthy = !before.stale && (await available(policy(flag)));
    if (!healthy) await unavailable(flag, before);
    const state = await snapshot(flag);
    const ready = healthy && same(before, state) && !state.stale && state.credited >= state.minimum;
    return {
      ...state,
      healthy,
      nextStage: ready ? (rolloutStages[rolloutStages.indexOf(state.stage) + 1] ?? null) : null,
    };
  }

  async function status(flag: string) {
    return check(flag, await snapshot(flag));
  }

  async function change(flag: string, expected: RolloutToken, target: RolloutStage, actor: string) {
    if (!actor.trim()) throw new RolloutConflict("Operator required");
    const state = await snapshot(flag);
    if (state.stale || !same(state, expected)) throw new RolloutConflict("Stale rollout");
    if (target === "off") {
      if (state.stage === "off") return state;
    } else {
      const checked = await check(flag, state);
      if (!same(state, checked) || !checked.nextStage || target !== checked.nextStage)
        throw new RolloutConflict("Unsafe stage or insufficient traffic");
    }
    const [written] = await db.batch(
      transition(
        flag,
        state,
        target,
        actor,
        target === "off" ? "Emergency stop" : "Operator advanced",
      ),
    );
    if (!written.length) throw new RolloutConflict("Stale rollout or insufficient traffic");
    return snapshot(flag);
  }

  async function assign(flag: string, visitor: string) {
    const p = policy(flag);
    const before = await snapshot(flag);
    if (before.stage === "off") return rolloutAssignment(p, before, visitor);
    const after = await check(flag, before);
    // A stop or new release may have won while the probe was in flight.
    const safe = after.healthy && same(before, after);
    return rolloutAssignment(p, safe ? after : { ...after, stage: "off" }, visitor);
  }

  // Only trusted server captures can provide evidence. Recompute membership and assignment
  // instead of trusting audience or variant labels, even from a projected OTLP event.
  function observation(event: InputEvent) {
    if (event.source !== "server" || !["rollout_exposure", "rollout_request"].includes(event.name))
      return;
    const x = event.properties;
    const p = byRevision.get(String(x.revision));
    if (
      !p ||
      Number(x.generation) !== p.generation ||
      !rolloutStages.includes(x.stage as RolloutStage)
    )
      return;
    const state = {
      revision: p.revision,
      generation: p.generation,
      version: Number(x.version),
      stage: x.stage as RolloutStage,
    };
    if (state.stage === "off" || !Number.isSafeInteger(state.version) || state.version < 1) return;
    const assigned = rolloutAssignment(p, state, event.subject);
    if (
      event.subject !== x.visitor ||
      x.audience !== assigned.audience ||
      x.variant !== assigned.variant
    )
      return;
    const projection: Statement[] = [];
    const { minimum, percent } = rolloutGates[state.stage];
    if (assigned.variant === "candidate") {
      const valid =
        typeof x.error === "boolean" &&
        typeof x.durationMs === "number" &&
        Number.isFinite(x.durationMs) &&
        x.durationMs >= 0;
      const guard = checkGuardrails(rolloutPlan, {
        errors: Number(x.error === true),
        slow: Number(
          typeof x.durationMs === "number" && x.durationMs >= rolloutMetricCatalog.slow.thresholdMs,
        ),
      });
      if (!valid || !guard.ok) {
        projection.push(
          ...transition(
            p.flag,
            state,
            "off",
            "guard",
            valid
              ? "Candidate " + guard.triggered.map((t) => t.id).join(", ")
              : "Telemetry unavailable",
          ),
        );
      } else if (
        event.name === "rollout_exposure" &&
        minimum &&
        (!percent || assigned.audience === "sample")
      ) {
        // Only retain enough distinct, consented subjects to satisfy the active gate.
        projection.push(
          sql(
            `INSERT OR IGNORE INTO rollout_visitors
          SELECT scope,flag,?,generation,version FROM (${latest})
          WHERE generation=? AND revision=? AND version=? AND stage=? AND (${total})<?`,
            event.subject,
            scope,
            p.flag,
            p.generation,
            p.revision,
            state.version,
            state.stage,
            scope,
            p.flag,
            minimum,
          ),
        );
      }
    }
    return { projection, unavailable: () => unavailable(p.flag, state) };
  }
  async function history(flag: string) {
    policy(flag);
    const [rows] = await db.batch([
      sql(
        `SELECT generation,version,revision,stage,actor,reason,at
      FROM rollout_history WHERE scope=? AND flag=? ORDER BY generation DESC,version DESC LIMIT 100`,
        scope,
        flag,
      ),
    ]);
    return rows;
  }
  return { snapshot, status, change, assign, observation, history };
}
