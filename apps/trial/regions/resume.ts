import { appendFileSync, readFileSync } from "node:fs"
const token = /WAKE_TOKEN=(\w+)/.exec(readFileSync("../.local/wake.env", "utf8"))![1]
const url = process.env.URL_!
const run = process.env.RUN ?? "g" + Date.now().toString(36)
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

for (const bytes of [0, 1700]) for (const pass of ["insert", "update"]) for (const parallel of [1, 5, 20, 60]) {
  const start = Date.now()
  const parts = await Promise.all(Array.from({ length: parallel }, (_, p) => call({ op: "writes", bytes, prefix: `${run}-v${bytes}-${parallel}-${p}`, count: 150 })))
  const ms = parts.flatMap((p) => p.ms)
  log(`writes ${parts[0].bytes}B ${pass} at ${parallel * 6}`, `${Math.round(ms.length / ((Date.now() - start) / 1000))}/s p50=${q(ms, 0.5)} p95=${q(ms, 0.95)} failed=${parts.reduce((s, p) => s + p.failed, 0)}`, parts.find((p) => p.error)?.error ?? "")
  await sleep(3_000)
}
await sleep(60 * 60_000)
await round(60)
log("DONE")
