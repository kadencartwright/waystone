// Does the fold reach the right answer when its input arrives in pieces, twice
// and out of order, and each run must wait for the one before it?
import { fold as replay, Identities, ordered, type FoldedRow } from "../../../ingest/src/fold.ts"
import type { IdentityFact } from "@waystone/protocol/contract"
import type { Event, Row, Trial } from "../context.ts"
import { pooled } from "../stats.ts"

const phase = "fold"
const PAGE = 5_000

async function everything(t: Trial, table: string, key: string) {
  const all: Row[] = []
  let after = ""
  for (;;) {
    const page = await t.rows(
      `SELECT * FROM waymark.${table} WHERE project_id = '${phase}' AND distinct_id LIKE '${t.run}-%'
       ${after} ORDER BY ${key} LIMIT ${PAGE}`,
    )
    all.push(...page)
    if (page.length < PAGE) return all
    // Copies of one row can straddle a page. Overlapping is harmless here.
    const last = page.at(-1)![key]
    after = `AND ${key} >= ${typeof last === "number" ? last : `'${String(last).replaceAll("'", "''")}'`}`
    if (page.every((row) => row[key] === last)) throw new Error("A page holds one key only")
  }
}

const truthy = (value: unknown) => value === true || Number(value) === 1

export async function fold(t: Trial) {
  const { report } = t
  const { users, waves } = t.sizes.fold
  const person = (n: number) => t.id("person-" + n)
  const device = (n: number, w: number) => t.id(`device-${n}-${w}`)
  const expectedFacts = new Set<string>()
  const owner = new Map<string, string>()
  let conflicts = 0

  const runs: string[][] = []
  for (let w = 0; w < waves; w++) {
    const requests: Event[][] = []
    for (let n = 0; n < users; n++) {
      const at = Date.now()
      const request = [
        t.event("Page viewed", device(n, w), {}, at - 5_000),
        t.event("$identify", person(n), {
          $anon_distinct_id: device(n, w),
          $set: { plan: ["free", "plus", "pro"][(n + w) % 3], wave: w },
          $set_once: { first_wave: w },
        }),
      ]
      // An event from an offline phone. It arrives now and is older than
      // everything above, so its trait must lose.
      if (w > 0 && n % 4 === 0)
        request.push(t.event("Synced", person(n), { $set: { wave: -1 } }, at - 3_600_000))
      if (n % 7 === 0) request.push(t.event("Cleared", person(n), { $unset: ["plan"] }, at + 1))
      for (const e of request) {
        if (e.event === "$identify") expectedFacts.add("signed:" + e.uuid)
        if (e.event === "$identify" || e.event === "Cleared")
          expectedFacts.add("signed:" + e.uuid + ":traits")
      }
      owner.set(device(n, w), person(n))
      requests.push(request)
    }
    await pooled(requests, 20, (request) => t.accepted(phase, request))
    // A third of the requests are retried, as after a lost response.
    await pooled(
      requests.filter((_, n) => n % 3 === 0),
      20,
      (request) => t.accepted(phase, request),
    )
    // Someone else claims a device that already has an owner.
    const claims = Array.from({ length: Math.ceil(users / 10) }, (_, n) =>
      t.event("$identify", person((n * 10 + 1) % users), { $anon_distinct_id: device(n * 10, w) }),
    ).filter((e) => owner.get(String(e.properties.$anon_distinct_id)) !== e.distinct_id)
    await pooled(claims, 20, (e) => t.accepted(phase, [e]))
    for (const e of claims) expectedFacts.add("signed:" + e.uuid)
    conflicts += claims.length

    const count = await t.arrived(
      "identity_facts",
      phase,
      expectedFacts.size,
      `distinct_id LIKE '${t.run}-%'`,
      "fact_id",
    )
    report.check(
      phase,
      `wave ${w + 1}: every fact arrives once deduplicated`,
      count === expectedFacts.size,
      String(expectedFacts.size),
      count,
    )
    const { finished, states } = await t.fold(phase)
    runs.push(states)
    report.check(phase, `wave ${w + 1}: the fold finishes`, finished, "reaches idle", states)
  }
  report.measure(phase, "states seen per wave", { runs })

  const facts = new Map(
    ordered((await everything(t, "identity_facts", "fact_id")) as unknown as IdentityFact[]).map((f) => [
      f.fact_id,
      f,
    ]),
  )
  const rows = (await everything(t, "identities", "version")).map(
    (row) =>
      ({
        ...row,
        is_identified: truthy(row.is_identified),
        version: Number(row.version),
      }) as unknown as FoldedRow,
  )
  const missing = [...expectedFacts].filter((id) => !facts.has(id))
  const extra = [...facts.keys()].filter((id) => !expectedFacts.has(id))
  report.check(
    phase,
    "facts are exactly the ones sent",
    !missing.length && !extra.length,
    "none missing or extra",
    {
      missing: missing.length,
      extra: extra.length,
    },
  )

  const decisions = new Map<string, Set<number>>()
  const statuses: Record<string, number> = {}
  for (const row of rows) {
    if (row.kind !== "decision") continue
    const seen = decisions.get(row.fact_id)
    if (seen) seen.add(row.version)
    else {
      decisions.set(row.fact_id, new Set([row.version]))
      statuses[row.status] = (statuses[row.status] ?? 0) + 1
    }
  }
  const undecided = [...facts.keys()].filter((id) => !decisions.has(id)).length
  const twice = [...decisions.values()].filter((versions) => versions.size > 1).length
  report.check(phase, "each fact is decided exactly once", !undecided && !twice, "none missing or repeated", {
    undecided,
    twice,
  })
  report.check(
    phase,
    "false claims are refused",
    (statuses.conflict ?? 0) === conflicts,
    String(conflicts),
    statuses,
  )

  // Fold everything again in one pass, in the order the live runs chose.
  const order = [...decisions]
    .map(([id, versions]) => [Math.min(...versions), id] as const)
    .sort((a, b) => a[0] - b[0])
  const inOrder = order.flatMap(([, id]) => facts.get(id) ?? [])
  const once = new Identities()
  replay(once, inOrder)
  const many = Identities.from(rows)
  const wrong = [
    ...new Set([...facts.values()].flatMap((f) => [f.distinct_id, f.source_id]).filter(Boolean)),
  ].filter((id) => JSON.stringify(sorted(once.resolve(id))) !== JSON.stringify(sorted(many.resolve(id))))
  report.check(
    phase,
    "many runs give the same people as one pass",
    !wrong.length,
    "0 different",
    wrong.slice(0, 5),
  )
  const stolen = [...owner].filter(([id, who]) => many.resolve(id).person_id !== who).length
  report.check(phase, "every device belongs to its first owner", !stolen, "0 wrong", stolen)

  // Two independent copies of a person's traits: the object flags read, and
  // the folded profile reports read.
  const { traits } = await t.probe<{ traits: Record<string, Row> }>({
    op: "read",
    project: phase,
    ids: Array.from({ length: Math.min(users, 200) }, (_, n) => person(n)),
    concurrency: 10,
  })
  const differ = Object.entries(traits).filter(
    ([id, stored]) => JSON.stringify(sorted(stored)) !== JSON.stringify(sorted(many.resolve(id).properties)),
  )
  report.check(
    phase,
    "flags and reports see the same traits",
    !differ.length,
    "0 different",
    differ.slice(0, 3),
  )
  const stale = Object.values(traits).filter(
    (stored) => stored.wave !== waves - 1 || stored.first_wave !== 0,
  ).length
  report.check(phase, "late events do not overwrite newer traits", !stale, "0 stale", stale)
  let swapped = 0
  for (let i = 1; i < inOrder.length; i++)
    if (inOrder[i].received_at_ms < inOrder[i - 1].received_at_ms) swapped++
  report.measure(phase, "facts folded after a later one", { swapped, facts: inOrder.length })
}

function sorted(value: object): unknown {
  return Object.entries(value)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, v]) => [key, v && typeof v === "object" && !Array.isArray(v) ? sorted(v) : v])
}
