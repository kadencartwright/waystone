// How do scans, times and refusals grow with the tables? Basin SQL estimates
// the memory of a window function before running it and answers 400 when it
// wants too much. Its documentation does not say where that point is. Both the
// fold and every report over events use window functions.
import { foldRun, members } from "../../../ingest/src/foldRun.ts"
import { ingestionRelations } from "../../../flags/src/worker/icebergRelations.ts"
import { eventRow } from "../../src/synthetic.ts"
import type { Answer, Trial } from "../context.ts"
import { OverBudget } from "../meter.ts"
import type { RunState } from "../state.ts"
import { pooled, round, sleep } from "../stats.ts"

const phase = "scale"
const DAY = 86_400_000
// Facts waiting for the fold at every step. A run takes at most this many.
const PENDING = 1_000

export async function fill(
  t: Trial,
  now: number,
  table: "events" | "copies" | "identities" | "facts" | "pending",
  from: number,
  to: number,
) {
  const { perCall, width, eventBytes } = t.sizes.scale
  const state = { project: scaleProject(t), users: t.sizes.scale.steps.at(-1)!.identities, bytes: eventBytes }
  const calls: { from: number; count: number }[] = []
  for (let at = from; at < to; at += perCall) calls.push({ from: at, count: Math.min(perCall, to - at) })
  let retries = 0
  await pooled(calls, width, async (call) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await t.probe<{ rows: number }>({ op: "rows", table, now, ...state, ...call })
      } catch (error) {
        // A copy of a row changes a count, so say when that may have happened.
        if (attempt === 4 || error instanceof OverBudget) throw error
        retries++
        await sleep(1_000 * 2 ** attempt)
      }
    }
  })
  return retries
}
let clock = 0
// Row counts must be exact, so every run has a project of its own.
let project = ""
export const scaleProject = (t: Trial) => "scale-" + t.run
const begin = (t: Trial, now: number) => {
  clock = now
  project = scaleProject(t)
}

const total = async (t: Trial, table: string) => {
  const answer = await t.sql(`SELECT COUNT(*) AS n FROM waymark.${table} WHERE project_id = '${project}'`)
  return answer.ok ? Number(answer.rows[0].n) : 0
}

export const brief = ({ ok, status, ms, bytes, files, error }: Answer) => ({
  ok,
  status,
  seconds: round(ms / 1_000),
  scannedMB: bytes === null ? null : round(bytes / 1e6),
  files,
  ...(error ? { error: error.slice(0, 200) } : {}),
})

// The questions asked at every size, answered from the same clock.
async function ask(t: Trial, size: { events: number; identities: number }, when: string) {
  const { report } = t
  const since = clock - DAY
  const relations = (names: string[]) => `WITH ${ingestionRelations(project, new Set(names)).join(",")}`

  const steps: Answer[] = []
  const start = Date.now()
  let facts = 0
  try {
    const result = await foldRun(
      async (sql) => {
        const answer = await t.sql(sql)
        steps.push(answer)
        if (!answer.ok) throw new Error(`Basin SQL answered ${answer.status}`)
        return answer.rows
      },
      { project, now: clock },
    )
    facts = result.facts.length
  } catch {
    // The failed statement is in `steps`.
  }
  const scanned = steps.every((step) => step.bytes !== null)
    ? steps.reduce((sum, step) => sum + step.bytes!, 0) / 1e9
    : null
  report.measure(phase, `${when}: one fold run`, {
    ...size,
    facts,
    seconds: round((Date.now() - start) / 1_000),
    scannedGB: scanned === null ? null : round(scanned),
    usdPerMonthHourly: scanned === null ? null : round(scanned * 720 * 0.0025),
    statements: steps.map(brief),
  })
  const worked = steps.every((step) => step.ok) && facts === PENDING
  report.check(
    phase,
    `${when}: the fold can run`,
    worked,
    `${PENDING} facts folded`,
    worked ? facts : steps.map(brief),
  )

  const daily = await t.sql(
    `${relations(["events"])} SELECT event, COUNT(*) AS n FROM events
     WHERE "timestamp" >= ${since} GROUP BY event ORDER BY event`,
  )
  const counts = new Map<string, number>()
  for (let n = 0; n < size.events; n++) {
    // Same arithmetic as the generator, without building every row.
    if ((n * 7_919) % (30 * DAY) > DAY) continue
    const name = eventRow(project, n, 1, clock, 0).event
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  const right =
    daily.ok &&
    daily.rows.length === counts.size &&
    daily.rows.every((row) => counts.get(String(row.event)) === Number(row.n))
  report.check(phase, `${when}: a one-day report runs and is right`, right, "exact counts", brief(daily))

  const people = await t.sql(
    `${relations(["events"])} SELECT COUNT(DISTINCT person_id) AS n FROM events WHERE "timestamp" >= ${since}`,
  )
  report.check(phase, `${when}: a one-day count of people runs`, people.ok, "accepted", brief(people))

  // The same day without resolving people or dropping duplicates. The gap is
  // what filtering by date before the window function could save.
  const floor = await t.sql(
    `SELECT event, COUNT(*) AS n FROM waymark.events
     WHERE project_id = '${project}' AND occurred_at_ms >= ${since} GROUP BY event`,
  )
  report.measure(phase, `${when}: the same day from the raw table`, brief(floor))

  const erasure: Answer[] = []
  await members(
    async (sql) => {
      const answer = await t.sql(sql)
      erasure.push(answer)
      return answer.rows
    },
    project,
    "user-5",
  )
  report.check(
    phase,
    `${when}: an erasure can find someone's devices`,
    erasure[0].ok,
    "accepted",
    brief(erasure[0]),
  )
}

export async function scale(t: Trial, state: RunState) {
  const { report } = t
  const done = (state.value.scale ??= { now: Date.now(), events: 0, identities: 0, pending: 0 })
  begin(t, done.now)
  state.save()
  if (!done.pending) {
    await fill(t, clock, "pending", 0, PENDING)
    done.pending = PENDING
    state.save()
  }
  const limit = Number(process.env.TRIAL_SCALE_STEPS) || t.sizes.scale.steps.length
  for (const step of t.sizes.scale.steps.slice(0, limit)) {
    if (step.events <= done.events && step.identities <= done.identities) continue
    const start = Date.now()
    let retries = await fill(t, clock, "events", done.events, step.events)
    retries += await fill(t, clock, "facts", done.identities, step.identities)
    retries += await fill(t, clock, "identities", done.identities, step.identities)
    const added = step.events - done.events
    done.events = step.events
    done.identities = step.identities
    state.save()
    const sent = (Date.now() - start) / 1_000
    const want = {
      events: step.events,
      identities: step.identities * 2,
      identity_facts: step.identities + PENDING,
    }
    const seen: Record<string, number> = {}
    await t.until(t.sizes.commitMinutes, async () => {
      for (const table of Object.keys(want)) seen[table] = await total(t, table)
      return Object.entries(want).every(([table, n]) => seen[table] >= n)
    })
    const exact = Object.entries(want).every(
      ([table, n]) => seen[table] === n || (retries > 0 && seen[table] > n),
    )
    const when = `${step.events.toLocaleString("en-US")} events, ${step.identities.toLocaleString("en-US")} people`
    report.check(phase, `${when}: every row arrives`, exact, JSON.stringify(want), { ...seen, retries })
    report.measure(phase, `${when}: filling`, {
      eventsPerSecond: Math.round(added / sent),
      seconds: round(sent),
    })
    await ask(t, step, when)
  }
}

// The same questions a day later, when compaction has had time to work.
export async function settled(t: Trial, state: RunState) {
  const { scale: done } = state.value
  if (!done?.events) return t.report.skip(phase, "the same questions later", "The scale phase has not run.")
  begin(t, done.now)
  const hours = Math.round((Date.now() - done.now) / 3_600_000)
  await ask(t, done, `${done.events.toLocaleString("en-US")} events, ${hours} h later`)
}
