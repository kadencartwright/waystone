// Is the deployment wired together at all? Nothing else runs if this fails.
import type { Trial } from "../context.ts"
import { round, summary } from "../stats.ts"

const phase = "smoke"

export async function smoke(t: Trial) {
  const { report } = t
  const health = await fetch(t.target.ingest + "/health", { signal: AbortSignal.timeout(30_000) })
  report.check(phase, "ingestion answers", health.status === 200, "200", health.status)
  report.measure(phase, "probe runs in", await t.probe<{ colo: string }>({ op: "where" }))

  // Production reads tables that nobody has written to yet. Whether they exist
  // decides whether the first fold needs its inert rows.
  for (const table of ["events", "identity_facts", "identities", "links", "denials", "repeats", "facts"]) {
    const { status, error } = await t.sql(`SELECT COUNT(*) AS n FROM waymark.${table}`)
    report.measure(phase, `waymark.${table} before this run wrote to it`, {
      status,
      error: error.slice(0, 160),
    })
  }

  const key = await t.release("smoke", true)
  const person = t.id("ann")
  await t.accepted("smoke", [
    t.event("$identify", person, { $anon_distinct_id: t.id("ann-phone"), $set: { plan: "pro" } }),
  ])
  const { traits } = await t.probe<{ traits: Record<string, { plan?: string }> }>({
    op: "read",
    project: "smoke",
    ids: [person],
    concurrency: 1,
  })
  report.check(
    phase,
    "the person's object has the trait",
    traits[person]?.plan === "pro",
    "plan=pro",
    traits[person],
  )
  const { variants } = await t.probe<{ variants: Record<string, number> }>({
    op: "evaluate",
    project: "smoke",
    key,
    ids: [person, t.id("stranger")],
    concurrency: 1,
  })
  report.check(
    phase,
    "a flag targets the stored trait",
    variants.on === 1 && variants.off === 1,
    "on for the person, off for a stranger",
    variants,
  )

  // The path between the two Workers. Local runs always had a service binding.
  const captured = await t.flags(
    "smoke",
    "capture",
    {
      context: { id: person },
      uuid: crypto.randomUUID(),
      event: "smoke bridge",
      timestamp: Date.now() - 5_000,
      properties: {},
    },
    { key },
  )
  report.check(phase, "flags accepts a capture", captured.status === 200, "200", captured)
  const flushed = await t.flags<{ lanes?: unknown[] }>("smoke", "exports", { op: "flush" })
  report.check(
    phase,
    "flags delivers it to ingestion",
    flushed.status === 200 && flushed.body.lanes?.length === 0,
    "no pending rows",
    flushed,
  )

  const start = Date.now()
  const rows = await t.arrived("events", "smoke", 2, `distinct_id = '${person}'`)
  report.check(phase, "both events reach Iceberg", rows === 2, "2 rows", rows)
  report.measure(phase, "first commit", { seconds: round((Date.now() - start) / 1_000) })
}

// How long until a report can see an event, and is every event there once?
export async function commit(t: Trial) {
  const phase = "commit"
  const { batches, everyMs, events } = t.sizes.commit
  const sent = new Map<string, number>()
  const lag: number[] = []
  const pending = new Set<string>()
  const look = async () => {
    const answer = await t.sql(
      `SELECT DISTINCT event FROM waymark.events WHERE project_id = 'commit' AND event LIKE '${t.run}-batch-%' LIMIT 10000`,
    )
    if (!answer.ok) return
    for (const row of answer.rows) {
      const name = String(row.event)
      if (pending.delete(name)) lag.push((Date.now() - sent.get(name)!) / 1_000)
    }
  }
  let sending = true
  const sender = (async () => {
    for (let n = 0; n < batches; n++) {
      const name = `${t.run}-batch-${n}`
      await t.accepted(
        "commit",
        Array.from({ length: events }, (_, i) => t.event(name, t.id("user-" + i))),
      )
      sent.set(name, Date.now())
      pending.add(name)
      await new Promise((resolve) => setTimeout(resolve, everyMs))
    }
    sending = false
  })()
  // The lag is known to within one polling interval.
  const watcher = t.until(t.sizes.commitMinutes + (batches * everyMs) / 60_000, async () => {
    await look()
    return !sending && !pending.size
  })
  await Promise.all([sender, watcher])
  const seconds = summary(lag)
  t.report.measure(phase, "seconds from accepted to visible", seconds)
  if (t.live) t.report.check(phase, "p95 visible within 7 minutes", seconds.p95 <= 420, "420 s", seconds.p95)
  const [{ n, d }] = await t.rows(
    `SELECT COUNT(*) AS n, COUNT(DISTINCT uuid) AS d FROM waymark.events
     WHERE project_id = 'commit' AND event LIKE '${t.run}-batch-%'`,
  )
  const expected = batches * events
  t.report.check(phase, "no event lost", Number(d) === expected, String(expected), Number(d))
  t.report.check(phase, "no event stored twice", Number(n) === Number(d), String(Number(d)), Number(n))
}
