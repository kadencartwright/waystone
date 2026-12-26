import { foldLinks } from "@waystone/alchemy-product/Identity"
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

export async function fold(t: Trial) {
  const { report } = t
  const { users, waves } = t.sizes.fold
  const person = (n: number) => t.id("person-" + n)
  const device = (n: number, w: number) => t.id(`device-${n}-${w}`)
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
    conflicts += claims.length

    const count = await t.arrived("links", phase, owner.size, `distinct_id LIKE '${t.run}-%'`, "distinct_id")
    report.check(
      phase,
      `wave ${w + 1}: each member is linked once`,
      count === owner.size,
      String(owner.size),
      count,
    )
    const { finished, states } = await t.fold(phase)
    runs.push(states)
    report.check(phase, `wave ${w + 1}: the fold finishes`, finished, "reaches idle", states)
  }
  report.measure(phase, "states seen per wave", { runs })

  const rows = await everything(t, "identities", "version")
  const actual = foldLinks(
    rows
      .filter((r) => r.kind === "link")
      .map((r) => ({
        member: String(r.distinct_id),
        owner: String(r.person_id),
        seq: Number(r.version),
      })),
  )
  const stolen = [...owner].filter(([id, who]) => actual.get(id) !== who)
  report.check(phase, "every device belongs to its first owner", !stolen.length, "0 wrong", {
    stolen: stolen.length,
    conflicts,
  })
  const profiles = new Map(
    rows
      .filter((r) => r.kind === "profile")
      .map((r) => [String(r.distinct_id), JSON.parse(String(r.properties_json))]),
  )
  const { traits } = await t.probe<{ traits: Record<string, Row> }>({
    op: "read",
    project: phase,
    ids: Array.from({ length: Math.min(users, 200) }, (_, n) => person(n)),
    concurrency: 10,
  })
  const differ = Object.entries(traits).filter(
    ([id, stored]) => JSON.stringify(sorted(stored)) !== JSON.stringify(sorted(profiles.get(id) ?? {})),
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
}

function sorted(value: object): unknown {
  return Object.entries(value)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([key, v]) => [key, v && typeof v === "object" && !Array.isArray(v) ? sorted(v) : v])
}
