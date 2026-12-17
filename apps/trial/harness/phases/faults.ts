// What clients and networks really do: retry, race, hang up, and send too much.
import type { Event, Trial } from "../context.ts"
import { pooled, sleep } from "../stats.ts"

const phase = "faults"

export async function faults(t: Trial) {
  const { report } = t
  const { requests } = t.sizes.faults
  const batch = (kind: string, n: number): Event[] => [
    t.event(t.id(kind), t.id(`${kind}-${n}`), { $set: { plan: "pro", n } }),
    t.event(t.id(kind), t.id(`${kind}-${n}`)),
  ]
  const numbers = Array.from({ length: requests }, (_, n) => n)

  // The same request five times at once.
  const raced = await pooled(numbers, 10, async (n) => {
    const events = batch("raced", n)
    const answers = await Promise.all(Array.from({ length: 5 }, () => t.send(phase, events)))
    return answers.every(({ status }) => status === 200)
  })
  report.check(
    phase,
    "five copies of a request at once are all accepted",
    raced.every(Boolean),
    "all 200",
    raced.filter(Boolean).length,
  )

  // The client hangs up at a random moment and tries again.
  let cut = 0
  const retried = await pooled(numbers, 10, async (n) => {
    const events = batch("cut", n)
    const first = await t.send(phase, events, { signal: AbortSignal.timeout(1 + ((n * 7) % 60)) })
    if (first.status === 0) cut++
    for (let attempt = 0; attempt < 5; attempt++) {
      if ((await t.send(phase, events)).status === 200) return true
      await sleep(250 * 2 ** attempt)
    }
    return false
  })
  report.check(
    phase,
    "every interrupted request succeeds on retry",
    retried.every(Boolean),
    "all",
    retried.filter(Boolean).length,
  )
  report.measure(phase, "requests cut off before an answer", { cut, of: requests })

  // A profile that would grow past 128 KiB keeps the event and says so.
  const big = t.id("big")
  const large = (key: string) => t.event(t.id("large"), big, { $set: { [key]: "x".repeat(70_000) } })
  await t.accepted(phase, [large("first")])
  const second = large("second")
  const { status, text } = await t.send(phase, [second], { v1: true })
  const outcome = status === 200 ? JSON.parse(text).results?.[second.uuid] : text
  report.check(
    phase,
    "an oversized profile is refused, not lost",
    outcome?.details === "profile_limit",
    "profile_limit warning",
    {
      status,
      outcome,
    },
  )

  // Anyone holding the public key may send events, but not change people.
  const forged = t.event("$identify", t.id("victim"), { $set: { plan: "free" } })
  const unsigned = await t.send(phase, [forged], { signed: false })
  report.check(phase, "an unsigned sign-in is refused", unsigned.status === 403, "403", unsigned.status)

  for (const kind of ["raced", "cut", "large"]) {
    const expected = kind === "large" ? 2 : requests * 2
    const stored = await t.arrived("events", phase, expected, `event = '${t.id(kind)}'`)
    report.check(phase, `${kind}: no event lost`, stored === expected, String(expected), stored)
  }
  // Late copies could still land, so let one more commit interval pass.
  await sleep(t.live ? 330_000 : 3_000)
  for (const kind of ["raced", "cut"]) {
    const where = `event = '${t.id(kind)}'`
    const [raw] = await t.rows(
      `SELECT COUNT(*) AS n FROM waymark.events WHERE project_id = '${phase}' AND ${where}`,
    )
    const [seen] = await t.reported(phase, `SELECT COUNT(*) AS n FROM events WHERE ${where}`)
    report.check(
      phase,
      `${kind}: reports count each event once`,
      Number(seen.n) === requests * 2,
      String(requests * 2),
      {
        reported: Number(seen.n),
        stored: Number(raw.n),
      },
    )
  }
  const [victim] = await t.rows(
    `SELECT COUNT(*) AS n FROM waymark.events WHERE project_id = '${phase}' AND distinct_id = '${t.id("victim")}'`,
  )
  report.check(
    phase,
    "nothing from the refused sign-in is stored",
    Number(victim.n) === 0,
    "0",
    Number(victim.n),
  )

  const { finished, states } = await t.fold(phase)
  report.check(phase, "the fold finishes", finished, "reaches idle", states)
  // Racing copies of one change report it more than once. The fold keeps one.
  const [folded] = await t.rows(
    `SELECT COUNT(*) AS n, COUNT(DISTINCT distinct_id) AS people FROM (
       SELECT DISTINCT version, distinct_id FROM waymark.identities
       WHERE project_id = '${phase}' AND kind = 'profile' AND distinct_id LIKE '${t.id("raced")}-%') p`,
  )
  report.check(
    phase,
    "a raced change is applied once",
    Number(folded.n) === requests && Number(folded.people) === requests,
    `${requests} profiles for ${requests} people`,
    folded,
  )
}
