// How long does capture keep accepting someone who opted out, and does anything
// accepted in that window ever show up in a report?
import type { Row, Trial } from "../context.ts"
import { round, sleep } from "../stats.ts"

const phase = "privacy"

export async function privacy(t: Trial) {
  const { report } = t
  const [quitter, leaver, device, stayer] = ["quitter", "leaver", "leaver-phone", "stayer"].map(t.id)
  const key = await t.release(phase, true)
  await t.accepted(phase, [
    t.event("before", quitter),
    t.event("before", device),
    t.event("$identify", leaver, { $anon_distinct_id: device, $set: { plan: "pro" } }),
    t.event("before", stayer, { $set: { plan: "pro" } }),
  ])
  await t.arrived("identity_facts", phase, 3, `distinct_id LIKE '${t.run}-%'`, "fact_id")
  await t.arrived("events", phase, 4, `distinct_id LIKE '${t.run}-%'`)
  const { finished, states } = await t.fold(phase)
  report.check(phase, "the fold links the device first", finished, "reaches idle", states)

  // Keeps sending until capture has refused for a while. Requests land on
  // different isolates, and each one has its own copy of the list.
  const keepSending = async (name: string, id: string, wanted: number) => {
    const start = Date.now()
    const slipped: string[] = []
    let last = 0
    let other = 0
    while (Date.now() - start < (t.sizes.consentSeconds + 25) * 1_000) {
      const event = t.event(name, id)
      const { status } = await t.send(phase, [event], { signed: false })
      const elapsed = Date.now() - start
      if (status !== wanted) {
        last = elapsed
        if (status === 200) slipped.push(event.uuid)
        else if (status !== 422) other++
      } else if (!t.live && elapsed > 5_000) break
      await sleep(500)
    }
    return { slipped, seconds: round(last / 1_000), other }
  }
  const limit = `${t.sizes.consentSeconds} s`

  // Wake an isolate's list first, so there is something stale to find.
  await t.accepted(phase, [t.event("warm", stayer)])
  const opted = await t.flags(phase, "consent", { id: quitter, allowEvents: false }, { key })
  report.check(phase, "the opt-out is accepted", opted.status === 200, "200", opted.status)
  const after = await keepSending("after opt-out", quitter, 422)
  report.check(
    phase,
    "capture refuses them within a minute",
    after.seconds <= t.sizes.consentSeconds && !after.other,
    limit,
    {
      seconds: after.seconds,
      slipped: after.slipped.length,
      otherAnswers: after.other,
    },
  )

  const before = await t.probe<{ variants: Row }>({
    op: "evaluate",
    project: phase,
    key,
    ids: [leaver],
    concurrency: 1,
  })
  const erased = await t.flags(phase, "privacy", { id: leaver, op: "erase", confirmed: true })
  report.check(phase, "the erasure is accepted", erased.status === 200, "200", erased)
  const { traits } = await t.probe<{ traits: Record<string, Row> }>({
    op: "read",
    project: phase,
    ids: [leaver, device],
    concurrency: 1,
  })
  const empty = Object.values(traits).every((stored) => !Object.keys(stored).length)
  report.check(phase, "their traits are gone at once", empty, "{}", traits)
  const now = await t.probe<{ variants: Row }>({
    op: "evaluate",
    project: phase,
    key,
    ids: [leaver],
    concurrency: 1,
  })
  report.check(
    phase,
    "flags stop targeting them at once",
    before.variants.on === 1 && now.variants.off === 1,
    "on, then off",
    {
      before: before.variants,
      after: now.variants,
    },
  )
  const gone = await keepSending("after erasure", device, 422)
  report.check(
    phase,
    "capture refuses their device within a minute",
    gone.seconds <= t.sizes.consentSeconds && !gone.other,
    limit,
    {
      seconds: gone.seconds,
      slipped: gone.slipped.length,
      otherAnswers: gone.other,
    },
  )
  const still = await t.send(phase, [t.event("after", stayer)])
  report.check(phase, "nobody else is affected", still.status === 200, "200", still.status)

  const back = await t.flags(phase, "consent", { id: quitter, allowEvents: true }, { key })
  report.check(phase, "opting back in is accepted", back.status === 200, "200", back.status)
  const returned = await keepSending("after opt-in", quitter, 200)
  report.check(
    phase,
    "capture accepts them again within a minute",
    returned.seconds <= t.sizes.consentSeconds,
    limit,
    returned.seconds,
  )

  // Now the reports. Everything that slipped through is in the raw table.
  const slipped = [...after.slipped, ...gone.slipped]
  const stored = slipped.length
    ? await t.arrived(
        "events",
        phase,
        slipped.length,
        `uuid IN (${slipped.map((id) => `'${id}'`).join(",")})`,
      )
    : 0
  const decisions = await t.arrived(
    "denials",
    phase,
    4,
    `distinct_id LIKE '${t.run}-%'`,
    "distinct_id, revision",
  )
  report.check(phase, "every decision reaches Iceberg", decisions === 4, "4", decisions)
  const rows = await t.reported(
    phase,
    `SELECT uuid, event, distinct_id, person_id FROM events WHERE distinct_id LIKE '${t.run}-%' LIMIT 10000`,
  )
  const visible = new Set(rows.map((row) => row.uuid))
  const leaks = slipped.filter((id) => visible.has(id)).length
  report.check(phase, "reports show nothing that slipped through", !leaks, "0", {
    leaks,
    slippedAndStored: stored,
  })
  const traces = rows.filter((row) =>
    [row.distinct_id, row.person_id].some((id) => id === leaver || id === device),
  ).length
  report.check(phase, "reports show nothing of the erased account", !traces, "0", traces)
  const kept = rows.filter((row) => row.distinct_id === quitter && row.event === "before").length
  report.check(phase, "events from before the opt-out remain", kept === 1, "1", kept)
}
