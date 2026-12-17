import { createHmac, randomUUID } from "node:crypto"
import type { Config } from "@waystone/core/types"
import { ingestionRelations } from "../../flags/src/worker/icebergRelations.ts"
import type { ProbeRequest } from "../src/probe.ts"
import type { ProjectName, TrialKeys } from "../src/keys.ts"
import type { Meter } from "./meter.ts"
import type { Report } from "./report.ts"
import type { Sizes } from "./sizes.ts"
import { sleep } from "./stats.ts"

export type Target = {
  mode: "local" | "live"
  ingest: string
  flags: string
  probe: string
  warehouse: string
  sql: string
}
export type Row = Record<string, unknown>
export type Answer = {
  ok: boolean
  status: number
  rows: Row[]
  ms: number
  bytes: number | null
  files: number | null
  // Cloudflare's own words. They can quote the statement, which is synthetic.
  error: string
}
type Timed = { ms: number[]; failed: number }

export type Event = {
  uuid: string
  event: string
  distinct_id: string
  timestamp: string
  properties: Row
}

export class Trial {
  constructor(
    readonly target: Target,
    readonly keys: TrialKeys,
    readonly sqlToken: string,
    readonly sizes: Sizes,
    readonly meter: Meter,
    readonly report: Report,
    // Marks this run's IDs. A second run on the same stack must not meet the
    // first one's users.
    readonly run: string,
  ) {}

  get live() {
    return this.target.mode === "live"
  }

  id = (name: string) => `${this.run}-${name}`

  event(event: string, distinct_id: string, properties: Row = {}, at = Date.now()): Event {
    return { uuid: randomUUID(), event, distinct_id, timestamp: new Date(at).toISOString(), properties }
  }

  // Signs like an application backend would, so the project accepts identity.
  async send(
    project: ProjectName,
    events: Event[],
    { signed = true, signal, v1 = false }: { signed?: boolean; signal?: AbortSignal; v1?: boolean } = {},
  ) {
    const { id, key, adminKey } = this.keys.project(project)
    const body = JSON.stringify(v1 ? { batch: events } : events)
    const sent = String(Date.now())
    this.meter.add({
      workerRequests: 1,
      streamBytes: body.length + 300 * events.length,
      objectRequests: 2 * new Set(events.filter((e) => e.properties.$set).map((e) => e.distinct_id)).size,
    })
    const start = performance.now()
    try {
      const response = await fetch(this.target.ingest + (v1 ? "/i/v1/analytics/events" : "/batch/"), {
        method: "POST",
        signal: signal ?? AbortSignal.timeout(30_000),
        headers: {
          "Content-Type": "application/json",
          ...(v1 ? { Authorization: "Bearer " + key } : { "X-Project-Key": key }),
          ...(signed
            ? {
                "X-Waymark-Timestamp": sent,
                "X-Waymark-Signature": createHmac("sha256", adminKey)
                  .update(`waymark-v1\n${id}\n${sent}\n`)
                  .update(body)
                  .digest("hex"),
              }
            : {}),
        },
        body,
      })
      const text = await response.text()
      return { status: response.status, ms: performance.now() - start, text }
    } catch (error) {
      // No answer. The events may or may not have been stored.
      return { status: 0, ms: performance.now() - start, text: String(error) }
    }
  }

  async accepted(project: ProjectName, events: Event[]) {
    const { status, text } = await this.send(project, events)
    if (status !== 200) throw new Error(`Ingestion answered ${status}: ${text.slice(0, 200)}`)
  }

  async sql(statement: string): Promise<Answer> {
    const { warehouse, sql } = this.target
    const [account, ...bucket] = warehouse.split("_")
    const url =
      sql ||
      `https://api.sql.cloudflarestorage.com/api/v1/accounts/${account}/basin-sql/query/${bucket.join("_")}`
    const start = performance.now()
    const answer = (status: number, rest: Partial<Answer> = {}): Answer => ({
      ok: false,
      status,
      rows: [],
      ms: performance.now() - start,
      bytes: null,
      files: null,
      error: "",
      ...rest,
    })
    let result: Answer
    try {
      const response = await fetch(url, {
        method: "POST",
        signal: AbortSignal.timeout(120_000),
        headers: { Authorization: "Bearer " + this.sqlToken, "Content-Type": "application/json" },
        body: JSON.stringify({ warehouse, query: statement }),
      })
      const text = await response.text()
      if (!response.ok) result = answer(response.status, { error: text.slice(0, 400) })
      else {
        const { success, result: body } = JSON.parse(text)
        const complete = success === true && Array.isArray(body?.rows) && body.truncated !== true
        result = answer(response.status, {
          ok: complete,
          rows: body?.rows ?? [],
          bytes: body?.metrics?.bytes_scanned ?? null,
          files: body?.metrics?.files_scanned ?? null,
          error: complete ? "" : "Incomplete result",
        })
      }
    } catch (error) {
      result = answer(0, { error: String(error) })
    }
    // Failed queries are not billed.
    if (result.ok) this.meter.query(result.bytes)
    return result
  }

  async rows(statement: string) {
    const answer = await this.sql(statement)
    if (!answer.ok) throw new Error(`Basin SQL answered ${answer.status}: ${answer.error}`)
    return answer.rows
  }

  // What a report sees: duplicates dropped, people resolved, opt-outs hidden.
  reported(project: ProjectName, select: string) {
    const names = new Set(["events", "identities"])
    return this.rows(`WITH ${ingestionRelations(project, names).join(",")} ${select}`)
  }

  async probe<T = Timed>(input: ProbeRequest): Promise<T> {
    const calls = "ids" in input ? input.ids.length : 0
    this.meter.add({
      // A reach asks every 20 to 50 ms in each region, for a few seconds.
      workerRequests:
        1 + (input.op === "evaluate" ? calls : input.op === "reach" ? 150 * input.regions.length : 0),
      objectRequests: input.op === "create" ? calls * 2 : calls,
    })
    const response = await fetch(this.target.probe, {
      method: "POST",
      signal: AbortSignal.timeout(120_000),
      headers: { Authorization: "Bearer " + this.keys.probe, "Content-Type": "application/json" },
      body: JSON.stringify(input),
    })
    const body = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(`Probe answered ${response.status}: ${JSON.stringify(body)}`)
    if (input.op === "rows") this.meter.add({ streamBytes: (body as { bytes: number }).bytes })
    return body as T
  }

  async admin(project: ProjectName, operation: "status" | "fold" | "repeats") {
    const response = await fetch(`${this.target.ingest}/admin/${operation}`, {
      method: operation === "status" ? "GET" : "POST",
      signal: AbortSignal.timeout(120_000),
      headers: { Authorization: "Bearer " + this.keys.project(project).adminKey },
    })
    if (!response.ok) throw new Error(`Admin ${operation} answered ${response.status}`)
    return (await response.json()) as Row
  }

  // Management routes take the owner's key. Product routes take an SDK key.
  async flags<T = Row>(
    project: ProjectName,
    path: string,
    body?: unknown,
    { method = body ? "POST" : "GET", key = this.keys.admin } = {},
  ) {
    this.meter.add({ workerRequests: 1 })
    const response = await fetch(`${this.target.flags}/v1/${project}/${path}`, {
      method,
      signal: AbortSignal.timeout(60_000),
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    })
    const result = (await response.json().catch(() => ({}))) as T
    return { status: response.status, body: result }
  }

  // A release whose only rule needs a stored trait, or one that needs none.
  async release(project: ProjectName, targeted: boolean) {
    const { body } = await this.flags<{ version: number }>(project, "config")
    const config: Config = {
      segments: {},
      flags: [
        {
          key: "trial",
          enabled: true,
          fallback: "off",
          variants: [
            { key: "off", weight: 0, value: false },
            { key: "on", weight: 10_000, value: true },
          ],
          rules: [
            {
              name: "Everyone on pro",
              when: targeted ? { path: "attributes.plan", op: "eq", value: "pro" } : { all: [] },
            },
          ],
        },
      ],
    } as Config
    const published = await this.flags(
      project,
      "config",
      { version: body.version, config, message: "Trial" },
      { method: "PUT" },
    )
    if (published.status !== 200) throw new Error("Publishing a release answered " + published.status)
    const { body: sdk } = await this.flags<{ key: string }>(project, "key")
    return sdk.key
  }

  // Polls until the check returns something, or gives up and returns undefined.
  async until<T>(minutes: number, check: () => Promise<T | undefined | false>, every = this.sizes.pollMs) {
    const deadline = Date.now() + minutes * 60_000
    for (;;) {
      const found = await check()
      if (found) return found
      if (Date.now() > deadline) return undefined
      await sleep(every)
    }
  }

  // Waits until a table holds this many different values of a column.
  async arrived(table: string, project: ProjectName, count: number, where = "TRUE", column = "uuid") {
    const sql = `SELECT COUNT(*) AS n FROM (SELECT DISTINCT ${column} FROM waymark.${table}
      WHERE project_id = '${project}' AND ${where}) seen`
    let n = 0
    await this.until(this.sizes.commitMinutes, async () => {
      const answer = await this.sql(sql)
      if (answer.ok) n = Number(answer.rows[0]?.n ?? 0)
      return n >= count
    })
    return n
  }

  // Runs the fold until it has decided every fact that is visible. It asks far
  // more often than rows can land, so a run that does not wait for the one
  // before it folds the same facts twice.
  async fold(project: ProjectName) {
    const states: string[] = []
    const finished = await this.until(
      this.sizes.foldMinutes,
      async () => {
        const { state } = await this.admin(project, "fold")
        if (states.at(-1) !== state) states.push(String(state))
        return state === "idle"
      },
      this.sizes.pollMs / 10,
    )
    return { finished: !!finished, states }
  }
}
