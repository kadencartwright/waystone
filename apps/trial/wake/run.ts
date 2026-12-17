// node --experimental-strip-types run.ts <minutes idle...>. Writes every call to .local/wake.jsonl.
import { appendFileSync, readFileSync } from "node:fs"
const env = readFileSync("../.local/wake.env", "utf8")
const token = /WAKE_TOKEN=(\w+)/.exec(env)![1]
const url = process.env.WAKE_URL!
const idle = process.argv.slice(2).map(Number)
const run = "w" + Date.now().toString(36)
const N = 150
const kinds = ["HEAVY", "LIGHT", "BARE"]
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
async function call(op: string, group: string, which = kinds, n = N) {
  const all: any[] = []
  for (let at = 0; at < n; at += 30) {
    const ids = Array.from({ length: Math.min(30, n - at) }, (_, i) => `${run}-${group}-${at + i}`)
    const response = await fetch(url, { method: "POST", headers: { authorization: "Bearer " + token }, body: JSON.stringify({ op, kinds: which, ids }) })
    if (!response.ok) throw new Error(op + " " + response.status + " " + (await response.text()).slice(0, 300))
    const { colo, out } = (await response.json()) as any
    for (const row of out) all.push({ op, group, colo, at: Date.now(), ...row })
  }
  appendFileSync("../.local/wake.jsonl", all.map((r) => JSON.stringify({ run, ...r })).join("\n") + "\n")
  return all
}
const q = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.ceil(a.length * p) - 1]
function show(name: string, rows: any[]) {
  for (const kind of kinds) {
    const mine = rows.filter((r) => r.kind === kind)
    if (!mine.length) continue
    const line = (label: string, r: any[]) => r.length && `${label} n=${r.length} p50=${q(r.map((x) => x.ms), 0.5)} p95=${q(r.map((x) => x.ms), 0.95)}`
    console.log(new Date().toISOString().slice(11, 19), name.padEnd(12), kind.padEnd(6), line("all", mine), "|", line("new isolate", mine.filter((r) => r.result?.isolate)) || "", "|", line("warm isolate, new object", mine.filter((r) => r.result && !r.result.isolate && r.result.object)) || "", "|", line("awake", mine.filter((r) => r.result && !r.result.object)) || "")
  }
}
const touched = new Map<number, number>()
for (const minutes of [...idle].sort((a, b) => b - a)) {
  show("create", await call("create", "idle" + minutes))
  touched.set(minutes, Date.now())
}
show("never seen", await call("look", "never"))
show("second look", await call("look", "never"))
touched.set(0, Date.now())
for (const minutes of [...idle].sort((a, b) => a - b)) {
  await sleep(touched.get(minutes)! + minutes * 60_000 - Date.now())
  show(`idle ${minutes}m`, await call("look", "idle" + minutes))
  if (minutes === 15) {
    show("empty 15m", await call("look", "never"))
  }
}
const places = await call("where", "idle" + Math.min(...idle), ["HEAVY", "LIGHT", "BARE"], 60)
const count: Record<string, number> = {}
for (const p of places) count[p.kind + " " + p.colo + "->" + p.result] = (count[p.kind + " " + p.colo + "->" + p.result] ?? 0) + 1
console.log("places", count)
console.log("DONE")
