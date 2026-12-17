// What happens at many times the expected traffic, and during a deployment?
// The answer that matters most: is every accepted event stored?
import type { Trial } from "../context.ts"
import type { Stage } from "../sizes.ts"
import { openLoop, round, sleep, summary } from "../stats.ts"
import { runAlchemy } from "../alchemy.ts"

const phase = "load"
type Tally = { accepted: number; unknown: number; statuses: Record<string, number>; retried: number }

async function run(t: Trial, stage: Stage) {
  const name = t.id(stage.name)
  const tally: Tally = { accepted: 0, unknown: 0, statuses: {}, retried: 0 }
  const first: number[] = []
  const result = await openLoop(stage, async (n) => {
    const events = Array.from({ length: stage.events }, (_, i) => {
      const user = (n * stage.events + i) % stage.users
      return t.event(name, `${name}-${user}`, {
        // SDKs repeat the same traits on almost every event.
        $set: stage.changing ? { plan: "pro", step: n } : { plan: "pro", country: "NL" },
        $current_url: "https://app.example.com/library",
        filler: "x".repeat(600),
      })
    })
    // Clients retry what was not accepted. So does this one, with the same IDs.
    let unsure = false
    for (let attempt = 0; attempt < 4; attempt++) {
      const { status, ms } = await t.send(phase, events)
      if (!attempt) first.push(ms)
      else tally.retried++
      tally.statuses[status] = (tally.statuses[status] ?? 0) + 1
      if (status === 200) {
        tally.accepted += events.length
        return
      }
      // A 5xx may follow a partial send, and silence proves nothing.
      unsure ||= status === 0 || status >= 500
      await sleep(500 * 2 ** attempt)
    }
    if (unsure) tally.unknown += events.length
  })
  t.report.measure(phase, `${stage.name}: ${stage.rate} requests/s of ${stage.events} events`, {
    statuses: tally.statuses,
    retried: tally.retried,
    firstAttemptMs: summary(first),
    fromScheduleMs: summary(result.ms),
    // Above zero means this machine could not keep up, not Cloudflare.
    heldBackHere: result.late,
    seconds: result.seconds,
  })
  return { name, tally, total: result.total }
}

export async function load(t: Trial) {
  const { report } = t
  const { stages, deploySeconds } = t.sizes.load
  const finished: { stage: string; name: string; tally: Tally }[] = []
  for (const stage of stages) {
    const { name, tally, total } = await run(t, stage)
    finished.push({ stage: stage.name, name, tally })
    const refused = 1 - (tally.statuses[200] ?? 0) / Object.values(tally.statuses).reduce((a, b) => a + b, 0)
    if (stage.name === "steady")
      report.check(phase, "steady: refused requests", refused <= 0.001, "0.1%", round(refused * 100) + "%")
    report.check(
      phase,
      `${stage.name}: every request is accepted in the end`,
      tally.accepted === total * stage.events,
      String(total * stage.events),
      tally.accepted,
    )
    // Let one stage's queues empty before the next one is measured.
    await sleep(t.live ? 15_000 : 500)
  }

  if (!t.live) report.skip(phase, "deploying under load", "A local run has nothing to deploy to.")
  else {
    // A new version restarts every object. Requests in flight must survive it.
    const steady = { ...stages[0], name: "deploy", seconds: deploySeconds }
    const traffic = run(t, steady)
    await sleep(20_000)
    const start = Date.now()
    const code = await runAlchemy("deploy", { TRIAL_REVISION: String(start) }, true)
    report.check(phase, "the deployment succeeds under load", code === 0, "exit 0", code)
    report.measure(phase, "deployment", { seconds: round((Date.now() - start) / 1_000) })
    const { name, tally, total } = await traffic
    finished.push({ stage: "deploy", name, tally })
    report.check(
      phase,
      "deploy: every request is accepted in the end",
      tally.accepted === total * steady.events,
      String(total * steady.events),
      tally.accepted,
    )
  }

  for (const { stage, name, tally } of finished) {
    const where = `event = '${name}'`
    const stored = await t.arrived("events", phase, tally.accepted, where)
    report.check(
      phase,
      `${stage}: every accepted event is stored`,
      stored >= tally.accepted && stored <= tally.accepted + tally.unknown,
      tally.unknown ? `${tally.accepted} to ${tally.accepted + tally.unknown}` : String(tally.accepted),
      stored,
    )
    const [{ n }] = await t.rows(
      `SELECT COUNT(*) AS n FROM waymark.events WHERE project_id = '${phase}' AND ${where}`,
    )
    report.measure(phase, `${stage}: stored copies`, { rows: Number(n), events: stored })
  }
}
