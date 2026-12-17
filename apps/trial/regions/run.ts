import { appendFileSync, readFileSync } from "node:fs"
const token = /WAKE_TOKEN=(\w+)/.exec(readFileSync("../.local/wake.env", "utf8"))![1]
const url = process.env.URL_!
const run = "g" + Date.now().toString(36)
const regions = ["wnam", "enam", "weur", "apac", "oc", "sam"]
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a)
async function call(body: object): Promise<any> {
  for (let attempt = 0; ; attempt++) {
    const response = await fetch(url, { method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify(body) })
    const text = await response.text()
    if (response.ok) return JSON.parse(text)
    if (attempt === 3) throw new Error(response.status + " " + text.slice(0, 300))
    await sleep(2_000)
  }
}
const q = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.ceil(a.length * p) - 1]
const waits = [0, 2, 15, 60]
const N = 60
const id = (r: string, w: number, i: number) => `${run}-${r}-${w}-${i}`
log("places", await call({ op: "where" }))
for (let from = 0; from < 200_000; from += 5_000) await call({ op: "fill", from, count: 5_000 })
log("filled")
for (const w of [...waits].reverse()) for (const r of regions) await call({ op: "people", ids: Array.from({ length: N }, (_, i) => id(r, w, i)) })
log("people")
async function round(w: number) {
  for (const region of regions) {
    const known = Array.from({ length: N }, (_, i) => id(region, w, i))
    const missing = known.map((x) => "no-" + x)
    const kinds = ["replica", "replica miss", "primary", "shard", "shard miss", "person", "person miss"]
    const ids = Object.fromEntries(kinds.map((k) => [k, k.endsWith("miss") ? missing : known]))
    const rows = (await call({ op: "reads", region, kinds, ids })) as any[]
    appendFileSync("../.local/regions.jsonl", rows.map((r) => JSON.stringify({ run, idle: w, region, ...r })).join("\n") + "\n")
    for (const kind of kinds) {
      const mine = rows.filter((r) => r.kind === kind)
      const ms = mine.filter((r) => !r.error).map((r) => r.ms)
      const right = mine.filter((r) => r.found === !kind.endsWith("miss")).length
      const by = [...new Set(mine.map((r) => r.region).filter(Boolean))].join(",")
      log(`idle ${w}m`, region.padEnd(5), kind.padEnd(13), `first=${mine[0].ms} p50=${q(ms, 0.5)} p95=${q(ms, 0.95)} max=${Math.max(...ms)} right=${right}/${N}`, by, mine.find((r) => r.error)?.error ?? "")
    }
  }
}
await round(0)
const lags: any[] = []
for (let i = 0; i < 15; i++) lags.push(await call({ op: "lag", id: `${run}-lag-${i}`, round: i }))
log("primary write ms", q(lags.map((l) => l.write), 0.5), q(lags.map((l) => l.write), 0.95))
for (const r of regions) { const l = lags.map((x) => x.lag[r]); log("lag ms", r, `p50=${q(l, 0.5)} max=${Math.max(...l)} never=${l.filter((x) => x === 0).length}`) }
for (const parallel of [1, 5, 20, 60]) {
  const start = Date.now()
  const parts = await Promise.all(Array.from({ length: parallel }, (_, p) => call({ op: "writes", prefix: `${run}-w${parallel}-${p}`, count: 150 })))
  const ms = parts.flatMap((p) => p.ms)
  log(`writes at ${parallel * 6} at once`, `${Math.round(ms.length / ((Date.now() - start) / 1000))}/s p50=${q(ms, 0.5)} p95=${q(ms, 0.95)} failed=${parts.reduce((s, p) => s + p.failed, 0)}`, parts.find((p) => p.error)?.error ?? "")
}
// Nothing touches the database, the shards or the runners in between.
for (const w of waits.slice(1)) { await sleep(w * 60_000); await round(w) }
log("DONE")
