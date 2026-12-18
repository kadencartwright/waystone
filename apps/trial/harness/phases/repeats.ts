// What does listing repeated events save a report, and what does it cost? Needs
// the rows that `scale` wrote. Adds a second delivery of one event in a
// thousand, lists them with the production queries and asks the same questions
// with and without the list.
import { ingestionRelations } from "../../../flags/src/worker/icebergRelations.ts"
import { findRepeats, listed } from "../../../ingest/src/repeats.ts"
import { COPY_EVERY } from "../../src/synthetic.ts"
import type { Answer, Trial } from "../context.ts"
import type { RunState } from "../state.ts"
import { round, sleep } from "../stats.ts"
import { brief, fill, scaleProject } from "./scale.ts"

const phase = "repeats"
const MINUTE = 60_000
const DAY = 1_440 * MINUTE

export async function repeats(t: Trial, state: RunState) {
  const { report } = t
  const { scale: rows } = state.value
  if (!rows?.events) return report.skip(phase, "reports with a list", "The scale phase has not run.")
  const project = scaleProject(t)
  const done = (state.value.repeats ??= { copies: 0, batch: 0 })
  const copies = Math.ceil(rows.events / COPY_EVERY)
  if (!done.copies) {
    await fill(t, rows.now, "copies", 0, copies)
    done.copies = copies
    state.save()
  }
  const stored = await t.until(t.sizes.commitMinutes, async () => {
    const [{ n }] = await t.rows(`SELECT COUNT(*) AS n FROM waymark.events WHERE project_id = '${project}'`)
    return Number(n) >= rows.events + copies && Number(n)
  })
  report.check(phase, "every copy arrives", !!stored, String(rows.events + copies), stored ?? "fewer")

  // Locally nobody waits for the safety margin.
  const now = t.live ? Date.now() + 16 * MINUTE : 0
  if (t.live) await sleep(16 * MINUTE)
  const steps: Answer[] = []
  const query = async (sql: string) => {
    const answer = await t.sql(sql)
    steps.push(answer)
    if (!answer.ok) throw new Error(`Basin SQL answered ${answer.status}: ${answer.error}`)
    return answer.rows
  }
  // The first search reads the list, so the table has to exist.
  await t.probe({ op: "repeats", project, batch: done.batch, rows: [{ source: "", uuid: "" }] })
  const visible = (batch: number, n: number) =>
    t.until(t.sizes.commitMinutes, async () => (await listed(query, project, batch).catch(() => 0)) >= n)
  if (!(await visible(done.batch, 1))) throw new Error("The list never became visible")
  steps.length = 0

  const searches: Record<string, unknown>[] = []
  let found = 0
  for (let more = true; more;) {
    const result = await findRepeats(query, {
      project,
      after: done.settled,
      now: now || Date.now() + 16 * MINUTE,
    })
    if (!result) break
    const last = steps.at(-1)!
    searches.push({ found: result.repeats.length, complete: result.complete, ...brief(last) })
    if (result.repeats.length) {
      done.batch++
      state.save()
      await t.probe({ op: "repeats", project, batch: done.batch, rows: result.repeats })
      if (!(await visible(done.batch, result.repeats.length)))
        throw new Error("Listed rows never became visible")
      found += result.repeats.length
    }
    if (result.complete) done.settled = result.through
    state.save()
    more = result.more
  }
  report.measure(phase, "searching all of history", { found, searches })
  const [{ n }] = await t.rows(
    `SELECT COUNT(DISTINCT uuid) AS n FROM waymark.repeats WHERE project_id = '${project}' AND uuid <> ''`,
  )
  report.check(phase, "every repeated event is listed, and no other", Number(n) === copies, String(copies), n)

  const settled = done.settled
  for (const [name, days, select] of [
    ["events by name, one day", 1, "event, COUNT(*) AS n"],
    ["people, one day", 1, "COUNT(DISTINCT person_id) AS n"],
    ["events by name, 30 days", 30, "event, COUNT(*) AS n"],
    ["people, 30 days", 30, "COUNT(DISTINCT person_id) AS n"],
  ] as const) {
    const since = String(rows.now - days * DAY)
    const window = { where: `"occurred_at_ms" >= ${since}`, since: [since] }
    const needsLinks = !select.startsWith("event")
    const ask = (reading: { settled?: number; links?: boolean; denials?: { erased: string[]; consent: [] } }) =>
      t.sql(
        `WITH ${ingestionRelations(project, new Set(["events"]), { window, people: false, ...reading }).join(",")}
         SELECT ${select} FROM events WHERE "timestamp" >= ${since}${
           select.startsWith("event") ? " GROUP BY event ORDER BY event" : ""
         }`,
      )
    const before: Answer[] = []
    const after: Answer[] = []
    const pruned: Answer[] = []
    // Taking turns keeps a busy minute from favouring one of them.
    for (let round = 0; round < (t.live ? 3 : 1); round++) {
      before.push(await ask({}))
      after.push(await ask({ settled }))
      pruned.push(await ask({ settled, links: needsLinks, denials: { erased: [], consent: [] } }))
    }
    const plain = (answer: Answer) =>
      JSON.stringify(answer.rows.map((r) => [r.event ?? "", Number(r.n)]).sort())
    const answered = before.filter((answer) => answer.ok)
    report.check(
      phase,
      `${name}: the list and pruning change no answer`,
      after.every((a) => a.ok && a.rows.length > 0 && answered.every((b) => plain(a) === plain(b))) &&
        pruned.every((p) => p.ok && p.rows.length > 0 && after.every((a) => plain(p) === plain(a))),
      "accepted, and equal across full, listed and pruned",
      { comparedWith: answered.length },
    )
    report.measure(phase, `${name}: time`, {
      everything: before.map(brief),
      listed: after.map(brief),
      pruned: pruned.map(brief),
      fastest: [before, after, pruned].map((all) =>
        round1(Math.min(...all.filter((a) => a.ok).map((a) => a.ms))),
      ),
    })
  }
  // Compare 30-day distinct-people query against old waymark.identities links join.
  const since30 = String(rows.now - 30 * DAY)
  const window30 = { where: `"occurred_at_ms" >= ${since30}`, since: [since30] }
  const oldSql =
    `WITH ${ingestionRelations(project, new Set(["events"]), { window: window30, people: false, settled })
      .join(",")
      .replace(
        /FROM waymark\.links l WHERE l\.project_id = '[^']+' AND l\.distinct_id <> ''/,
        `FROM waymark.identities l WHERE l.project_id = '${project}' AND l.kind = 'link'`,
      )} SELECT COUNT(DISTINCT person_id) AS n FROM events WHERE "timestamp" >= ${since30}`
  const oldTimes: Answer[] = []
  for (let round = 0; round < (t.live ? 3 : 1); round++) oldTimes.push(await t.sql(oldSql))
  report.measure(phase, "people, 30 days: old identities join vs waymark.links", {
    oldIdentitiesJoin: oldTimes.map(brief),
    fastest: round1(Math.min(...oldTimes.filter((a) => a.ok).map((a) => a.ms))),
  })
  if (t.live && process.env.TRIAL_SKIP_JOB !== "1") await job(t)
  else report.skip(phase, "the job itself on Cloudflare", "Skipped or local run.")
}
const round1 = (ms: number) => (Number.isFinite(ms) ? round(ms / 1_000) : null)

// The deployed job, on the copies that `faults` provoked through capture.
async function job(t: Trial) {
  const { report } = t
  const count = `SELECT COUNT(*) AS n FROM (SELECT source, uuid FROM waymark.events
    WHERE project_id = 'faults' GROUP BY source, uuid HAVING COUNT(*) > 1) copied`
  const start = Date.now()
  const states: unknown[] = []
  const settled = await t.until(
    60,
    async () => {
      const { state } = await t.admin("faults", "repeats")
      if (states.at(-1) !== state) states.push(state)
      const status = await t.admin("faults", "status")
      return Number(status.settled) > start && Number(status.settled)
    },
    MINUTE,
  )
  report.check(phase, "the deployed job reaches the present", !!settled, "within an hour", states)
  const [{ n: copied }] = await t.rows(count)
  const [{ n }] = await t.rows(
    `SELECT COUNT(*) AS n FROM (SELECT DISTINCT source, uuid FROM waymark.repeats
     WHERE project_id = 'faults' AND kind = 'event') l`,
  )
  report.check(phase, "it lists what capture stored twice", Number(n) === Number(copied), String(copied), n)
}
