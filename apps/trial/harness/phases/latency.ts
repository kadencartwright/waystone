// How long does it take to read a person's traits, depending on how long their
// object has been left alone? An object is read once per group, because
// reading it wakes it up.
import type { Trial } from "../context.ts"
import type { RunState } from "../state.ts"
import { round, sleep, summary } from "../stats.ts"

const phase = "latency"
type Timed = { ms: number[]; failed: number; traits?: Record<string, { plan?: string }> }
const CHUNK = 100

const group = (t: Trial, name: string) =>
  Array.from({ length: t.sizes.latency.perBucket }, (_, i) => t.id(`${name}-${i}`))

async function each(t: Trial, ids: string[], op: "read" | "create", region?: DurableObjectLocationHint) {
  const all = { ms: [] as number[], failed: 0, traits: {} as Record<string, { plan?: string }> }
  const { concurrency } = t.sizes.latency
  for (let at = 0; at < ids.length; at += CHUNK) {
    const common = { project: phase, ids: ids.slice(at, at + CHUNK), concurrency }
    const part = await t.probe<Timed>(op === "create" ? { op, region, ...common } : { op, ...common })
    all.ms.push(...part.ms)
    all.failed += part.failed
    Object.assign(all.traits, part.traits)
  }
  return all
}

async function read(t: Trial, name: string, ids: string[], expected: boolean, limit?: number) {
  const { ms, failed, traits } = await each(t, ids, "read")
  const right = ids.filter((id) => (traits[id]?.plan === "pro") === expected).length
  const result = summary(ms)
  t.report.check(
    phase,
    `${name}: every read is right`,
    right === ids.length && !failed,
    `${ids.length} right, 0 failed`,
    { right, failed },
  )
  t.report.measure(phase, `${name}: read from a Worker, ms`, result)
  if (limit && t.live) t.report.check(phase, `${name}: p95`, result.p95 <= limit, limit + " ms", result.p95)
}

const label = (seconds: number) =>
  seconds === 0 ? "just used" : seconds < 3_600 ? `idle ${seconds} s` : `idle ${seconds / 3_600} h`

export async function latency(t: Trial, state: RunState) {
  const { idle, later, regions } = t.sizes.latency
  const { touched } = state.value
  // Longest first, so their clocks run while the short ones are measured.
  for (const seconds of [...later, ...idle].sort((a, b) => b - a)) {
    const { failed, ms } = await each(t, group(t, "idle" + seconds), "create")
    touched[seconds] = Date.now()
    state.save()
    if (failed) throw new Error("Could not create every profile")
    if (seconds === 0)
      t.report.measure(phase, "first trait of a new person, ms (apply and confirm)", summary(ms))
  }
  for (const seconds of [...idle].sort((a, b) => a - b)) {
    await sleep(touched[seconds] + seconds * 1_000 - Date.now())
    await read(t, label(seconds), group(t, "idle" + seconds), true, seconds === 0 ? 20 : 100)
  }
  await read(t, "never seen", group(t, "never"), false, 100)

  // Capture creates the object near the person. The application server that
  // evaluates their flags may be on another continent.
  for (const region of regions) {
    const ids = group(t, "far-" + region)
    await each(t, ids, "create", region)
    await read(t, "object in " + region, ids, true)
  }

  // The whole evaluation, with and without a rule that needs a stored trait.
  const ids = group(t, "idle0")
  const evaluate = async (project: "latency" | "smoke", targeted: boolean) => {
    const key = await t.release(project, targeted)
    // The first call loads the release. A Worker keeps it for five seconds.
    const call = (some: string[]) =>
      t.probe<Timed & { variants: Record<string, number> }>({
        op: "evaluate",
        project,
        key,
        ids: some,
        concurrency: t.sizes.latency.concurrency,
      })
    await call(ids.slice(0, 1))
    const { ms, failed, variants } = await call(ids.slice(0, CHUNK))
    const name = targeted ? "evaluation that reads a trait" : "evaluation that reads none"
    t.report.check(phase, name + ": every answer is right", !failed && variants.on === ms.length, "all on", {
      failed,
      ...variants,
    })
    const result = summary(ms)
    t.report.measure(phase, name + ", ms", result)
    return result
  }
  const without = await evaluate("smoke", false)
  const withTrait = await evaluate("latency", true)
  const added = round(withTrait.p95 - without.p95)
  if (t.live) t.report.check(phase, "a stored trait adds at p95", added <= 30, "30 ms", added)
  else t.report.measure(phase, "a stored trait adds at p95, ms", { added })
}

// The groups that need an hour or a day. Run again later for the rest.
export async function later(t: Trial, state: RunState) {
  const { touched, read: done } = state.value
  for (const seconds of t.sizes.latency.later) {
    const name = label(seconds)
    const at = touched[seconds]
    if (!at) {
      t.report.skip(phase, name, "The latency phase has not run.")
      continue
    }
    if (done.includes(String(seconds))) continue
    const due = at + seconds * 1_000
    if (Date.now() < due) {
      console.log(`  ${name}: ready at ${new Date(due).toISOString()}. Run this phase again then.`)
      continue
    }
    await read(t, name, group(t, "idle" + seconds), true, 150)
    done.push(String(seconds))
    state.save()
    t.report.measure(phase, name + ": had really been idle", { hours: round((Date.now() - at) / 3_600_000) })
  }
}
