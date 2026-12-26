// What does a flag check cost a client on another continent, now that traits and
// audiences come from the nearest D1 replica? How long until a change, or an
// erasure, is seen everywhere? And what if more people arrive than D1 can take?
import type { Trial } from "../context.ts"
import { openLoop, round, sleep, summary } from "../stats.ts"

const phase = "replicas"
type Answer = { ms: number[]; failed: number; variants: Record<string, number>; colo?: string }
type Reach = { ms: number; after: Record<string, number | null> }

export async function replicas(t: Trial) {
  const { report } = t
  const { people, regions, rounds, quietSeconds, burst } = t.sizes.replicas
  const key = await t.release(phase, true)
  const known = Array.from({ length: people }, (_, i) => t.id("member-" + i))
  const unknown = Array.from({ length: people }, (_, i) => t.id("stranger-" + i))
  for (let at = 0; at < people; at += 20)
    await t.accepted(
      phase,
      known.slice(at, at + 20).map((id) => t.event("$set", id, { $set: { plan: "pro" } })),
    )
  await t.flush(phase)
  await sleep(2_000)

  const ask = (region: DurableObjectLocationHint, ids: string[], fresh = false) =>
    t.probe<Answer>({ op: "evaluate", project: phase, key, ids, concurrency: 5, region, fresh })
  for (const region of regions) {
    // The first call loads the release and wakes whatever is asleep.
    await ask(region, known.slice(0, 1))
    const near = await ask(region, known)
    const never = await ask(region, unknown)
    const primary = await ask(region, known, true)
    report.check(
      phase,
      `${region}: every answer is right`,
      near.variants.on === people && never.variants.off === people && primary.variants.on === people,
      `${people} on, ${people} off, ${people} on`,
      { known: near.variants, strangers: never.variants, primary: primary.variants },
    )
    const { p95 } = summary(near.ms)
    report.measure(phase, `${region}: flag check, ms`, { from: near.colo, ...summary(near.ms) })
    report.measure(phase, `${region}: flag check of a stranger, ms`, summary(never.ms))
    report.measure(phase, `${region}: the same from the primary, ms`, summary(primary.ms))
    if (t.live) report.check(phase, `${region}: p95`, p95 <= 100, "100 ms", p95)
  }

  for (const change of ["set", "erase"] as const) {
    const after: Record<string, (number | null)[]> = Object.fromEntries(regions.map((r) => [r, []]))
    const own: number[] = []
    for (let n = 0; n < rounds; n++) {
      const id = t.id(`${change}-${n}`)
      const reach = await t.probe<Reach>({ op: "reach", project: phase, key, id, change, regions })
      own.push(reach.ms)
      for (const region of regions) after[region].push(reach.after[region])
    }
    const name = change === "set" ? "a change" : "an erasure"
    const all = Object.values(after).flat()
    const slowest = Math.max(...all.map((ms) => ms ?? Infinity))
    report.measure(phase, `${name}: accepted in, ms`, summary(own))
    for (const region of regions)
      report.measure(
        phase,
        `${name}: ms until flags in ${region} show it`,
        summary(after[region].map((ms) => ms ?? Infinity)),
      )
    report.check(
      phase,
      `${name} shows everywhere within a second`,
      slowest <= 1_000,
      "1000 ms",
      Number.isFinite(slowest) ? slowest : "a region never showed it",
    )
  }

  await sleep(quietSeconds * 1_000)
  for (const region of regions) {
    const { ms, failed } = await ask(region, known.slice(0, 5))
    report.measure(phase, `${region}: after ${quietSeconds} quiet seconds, ms`, {
      first: round(ms[0] ?? NaN),
      slowestOfFive: round(Math.max(...ms)),
      failed,
    })
  }

  // Every event is a new person, so each one is a write to D1.
  const statuses: Record<string, number> = {}
  const arriving: string[] = []
  const during: number[] = []
  let busy = true
  const reader = (async () => {
    while (busy) {
      const { ms, failed } = await ask(regions[0], known.slice(0, 20))
      during.push(...ms, ...Array.from({ length: failed }, () => Infinity))
      await sleep(500)
    }
  })()
  const { ms } = await openLoop(burst, async (n) => {
    const ids = Array.from({ length: burst.events }, (_, i) => t.id(`burst-${n}-${i}`))
    arriving.push(...ids)
    const { status } = await t.send(
      phase,
      ids.map((id) => t.event("$set", id, { $set: { plan: "pro" } })),
    )
    statuses[status] = (statuses[status] ?? 0) + 1
  })
  busy = false
  await reader
  const ended = Date.now()
  report.measure(phase, `burst of ${burst.rate * burst.events} new people a second`, {
    statuses,
    captureMs: summary(ms),
    flagCheckMs: summary(during),
  })
  const requests = burst.rate * burst.seconds
  report.check(
    phase,
    "capture accepts the whole burst",
    statuses[200] === requests,
    String(requests),
    statuses,
  )
  // The objects retry what D1 refused. Nobody calls them again.
  let behind = arriving
  let first: number | undefined
  await t.until(20, async () => {
    const left: string[] = []
    for (let at = 0; at < behind.length; at += 1_000) {
      const some = behind.slice(at, at + 1_000)
      const { variants, failed } = await t.probe<Answer>({
        op: "evaluate",
        project: phase,
        key,
        ids: some,
        concurrency: 40,
      })
      if (failed || variants.on !== some.length) left.push(...some)
    }
    behind = left
    first ??= left.length
    return !left.length
  })
  report.measure(phase, "people in groups of 1000 still missing someone at the first look", { people: first })
  report.check(phase, "every copy lands without help", !behind.length, "0 people behind", behind.length)
  report.measure(phase, "caught up after the burst", { seconds: round((Date.now() - ended) / 1_000) })
}
