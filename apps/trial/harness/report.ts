import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Usage } from "./meter.ts"

type Values = Record<string, unknown>
export type Entry =
  // `limit` says what would have counted as a failure.
  | { kind: "check"; phase: string; name: string; pass: boolean; limit: string; measured: unknown }
  | { kind: "measure"; phase: string; name: string; values: Values }
  // Something this run could not test, and why. Never counted as a pass.
  | { kind: "skipped"; phase: string; name: string; reason: string }
  | { kind: "phase"; phase: string; minutes: number; usd: number; usage: Usage }

// One line per result, written as it happens, so an interrupted run keeps
// everything it learned.
export class Report {
  readonly entries: Entry[] = []
  readonly #file: string

  constructor(
    readonly directory: string,
    readonly mode: "local" | "live",
  ) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    this.#file = join(directory, "results.jsonl")
    if (existsSync(this.#file))
      this.entries = readFileSync(this.#file, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
  }

  #add(entry: Entry) {
    this.entries.push(entry)
    appendFileSync(this.#file, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n")
  }

  check(phase: string, name: string, pass: boolean, limit: string, measured: unknown) {
    this.#add({ kind: "check", phase, name, pass, limit, measured })
    console.log(`${pass ? "  ok  " : " FAIL "} ${phase}: ${name} (${show(measured)}, limit: ${limit})`)
  }

  measure(phase: string, name: string, values: Values) {
    this.#add({ kind: "measure", phase, name, values })
    console.log(`  --   ${phase}: ${name} ${show(values)}`)
  }

  skip(phase: string, name: string, reason: string) {
    this.#add({ kind: "skipped", phase, name, reason })
    console.log(` skip  ${phase}: ${name} (${reason})`)
  }

  done(phase: string, minutes: number, usd: number, usage: Usage) {
    this.#add({ kind: "phase", phase, minutes, usd, usage: { ...usage } })
  }

  get failures() {
    return this.entries.filter((entry) => entry.kind === "check" && !entry.pass).length
  }

  write() {
    const path = join(this.directory, "report.md")
    writeFileSync(path, markdown(this.entries, this.mode))
    return path
  }
}

const show = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value))
const cell = (value: unknown) => show(value).replaceAll("|", "\\|").replaceAll("\n", " ")

export function markdown(entries: Entry[], mode: string) {
  const checks = entries.filter((entry) => entry.kind === "check")
  const failed = checks.filter((entry) => !entry.pass)
  const skipped = entries.filter((entry) => entry.kind === "skipped")
  const phases = entries.filter((entry) => entry.kind === "phase")
  const usd = phases.reduce((sum, phase) => sum + phase.usd, 0)
  const lines = [
    "# Waystone trial",
    "",
    mode === "local"
      ? "**Local run.** It proves the harness and the code paths. Its timings and scan sizes say nothing about Cloudflare."
      : "**Live run on Cloudflare.**",
    "",
    `${checks.length - failed.length} of ${checks.length} checks passed, ${skipped.length} were skipped. Estimated use: $${usd.toFixed(2)} at list price, before allowances.`,
  ]
  const table = (title: string, rows: typeof checks) => {
    if (!rows.length) return
    lines.push("", "## " + title, "", "| Phase | Check | Measured | Limit |", "| --- | --- | --- | --- |")
    for (const row of rows)
      lines.push(`| ${row.phase} | ${cell(row.name)} | ${cell(row.measured)} | ${cell(row.limit)} |`)
  }
  table("Failed", failed)
  if (skipped.length) {
    lines.push("", "## Not tested", "")
    for (const { phase, name, reason } of skipped) lines.push(`- ${phase}: ${name}. ${reason}`)
  }
  const measures = entries.filter((entry) => entry.kind === "measure")
  if (measures.length) {
    lines.push("", "## Measurements", "", "| Phase | What | Values |", "| --- | --- | --- |")
    for (const { phase, name, values } of measures)
      lines.push(
        `| ${phase} | ${cell(name)} | ${cell(
          Object.entries(values)
            .map(([key, value]) => `${key} ${show(value)}`)
            .join(", "),
        )} |`,
      )
  }
  table(
    "Passed",
    checks.filter((entry) => entry.pass),
  )
  return lines.join("\n") + "\n"
}
