import type { Fact } from "../../../../packages/protocol/index.js"
import type { Experiment, Flag } from "../core/types.js"
import { activationKey, metricsFor, isNumeric } from "../core/measurement.js"
import { mac, unitHash, type Env } from "./common.js"

export type Study = Flag & { experiment: Experiment }
export type Evidence = {
  source: "browser" | "server" | "manual"
  subject: string
  uuid: string
  at: number
  buffer: number | null
}

export const subjectId = (env: Env, name: string, id: string) =>
  mac(env.UNIT_SECRET, ["analytics-v1", name, id])

export const releaseFact = (
  db: D1Database,
  name: string,
  version: number,
  at: number,
  reviewed: boolean,
  buffer: number | null,
) => {
  const row: Fact = {
    project_id: name,
    fact_id: "release-" + version,
    kind: "release",
    subject: "",
    unit: "",
    flag: "",
    variant: "",
    experiment: "",
    metric: "",
    event_uuid: "",
    source: "control",
    design: "",
    detail: JSON.stringify({ reviewed }),
    version,
    occurred_at_ms: at,
    value: 0,
  }
  return db
    .prepare("INSERT INTO exports(env,lane,payload,buffer_offset) VALUES (?,'facts',?,?)")
    .bind(name, JSON.stringify(row), buffer)
}

function fact(env: Env, name: string, study: Study, raw: string, evidence: Evidence) {
  const { id } = study.experiment
  const unit = unitHash(env, name, id, raw)
  return {
    project_id: name,
    unit,
    flag: study.key,
    experiment: id,
    subject: evidence.subject,
    event_uuid: evidence.uuid,
    source: evidence.source,
    occurred_at_ms: evidence.at,
  }
}

// The acceptance check, fact emission and reporting projection are a single
// statement. The triggers also cover the explicit measurement API.
export function admission(
  env: Env,
  name: string,
  study: Study,
  raw: string,
  variant: string,
  version: number,
  evidence: Evidence,
  servedVersion = version,
) {
  const common = fact(env, name, study, raw, evidence)
  const row: Fact = {
    ...common,
    kind: "exposure",
    fact_id: mac(env.UNIT_SECRET, ["enrollment", common.unit]),
    version: servedVersion,
    variant,
    metric: "",
    design: "",
    value: 1,
    detail: JSON.stringify({
      windowHours: study.experiment.windowHours,
      validatedVersion: version,
      unitKind: study.group ?? "person",
      group: study.group ?? "",
      isGroup: !!study.group,
    }),
  }
  return env.DB.prepare(
    `INSERT INTO exports(env,lane,payload,buffer_offset)
    SELECT d.env,'facts',json_set(?, '$.design',d.fingerprint),?
      FROM experiments d WHERE d.env=? AND d.id=?
      AND ?=(SELECT max(version) FROM releases WHERE env=d.env)
      AND NOT EXISTS(SELECT 1 FROM enrollments WHERE env=d.env AND experiment=d.id AND unit=?)
    RETURNING id`,
  ).bind(JSON.stringify(row), evidence.buffer, name, common.experiment, version, common.unit)
}

export function observation(
  env: Env,
  name: string,
  study: Study,
  raw: string,
  slot: number | typeof activationKey,
  evidence: Evidence,
  value = 1,
  eventId = "",
) {
  const common = fact(env, name, study, raw, evidence)
  const { experiment } = study
  const metric = slot === activationKey ? undefined : metricsFor(experiment)[slot]
  const numeric = !!metric && isNumeric(metric)
  const id = unitHash(
    env,
    name,
    "$event:" + experiment.id,
    JSON.stringify([common.unit, slot, numeric ? eventId : ""]),
  )
  const row: Fact = {
    ...common,
    kind: "outcome",
    fact_id: id,
    version: 0,
    variant: "",
    metric: metric?.key ?? activationKey,
    design: "",
    value,
    detail: JSON.stringify(slot === activationKey ? { activation: true } : { slot, numeric }),
  }
  const guard =
    slot === activationKey
      ? "e.activated_ms IS NULL"
      : numeric
        ? `NOT EXISTS(SELECT 1 FROM numeric_events WHERE env=e.env AND experiment=e.experiment
      AND unit=e.unit AND slot=? AND event_id=?)`
        : "(e.outcomes & ?) = 0"
  // Manual studies keep their original whole-second D1 clock. For a measured
  // study a trusted occurrence may be late, but never change a mature report.
  const start = experiment.measurement?.activation && slot !== activationKey ? "e.activated_ms" : "e.first_ms"
  const eligibility = experiment.measurement
    ? `${start}<=? AND ?<${start}+? AND unixepoch('subsec')*1000<${start}+?`
    : `e.enrolled<=unixepoch() AND unixepoch()<e.enrolled+?`
  const window = experiment.windowHours * 3600000
  const params = experiment.measurement
    ? [evidence.at, evidence.at, window, window + (experiment.measurement.latenessMinutes ?? 0) * 60000]
    : [window / 1000]
  return env.DB.prepare(
    `INSERT INTO exports(env,lane,payload,buffer_offset)
    SELECT e.env,'facts',json_set(?, '$.design',d.fingerprint, '$.version',e.served_version, '$.variant',e.variant),?
    FROM enrollments e JOIN experiments d ON d.env=e.env AND d.id=e.experiment
    WHERE e.env=? AND e.experiment=? AND e.unit=? AND ${eligibility} AND ${guard}
    RETURNING id`,
  ).bind(
    JSON.stringify(row),
    evidence.buffer,
    name,
    experiment.id,
    common.unit,
    ...params,
    ...(slot === activationKey ? [] : numeric ? [slot, id] : [1 << slot]),
  )
}
