import { makeSql, counter } from "@alchemy.run/cloudflare/Basin/Sql"
import { Effect } from "effect"
import { productSql } from "../../flags/src/worker/productSql.ts"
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

  async send(
    project: ProjectName,
    events: Event[],
    { signed = true, signal }: { signed?: boolean; signal?: AbortSignal } = {},
  ) {
    const start = performance.now()
    const key = signed
      ? "fs_" +
        createHmac("sha256", this.keys.admin)
          .update(JSON.stringify(["sdk-v1", project]))
          .digest("hex")
      : this.keys.project(project).key
    try {
      let text = ""
      for (const { distinct_id, timestamp, ...event } of events) {
        this.meter.add({ workerRequests: 1, streamBytes: JSON.stringify(event).length + 300 })
        const response = await fetch(this.target.flags + "/v1/" + project + "/capture", {
          method: "POST",
          signal: signal ?? AbortSignal.timeout(30000),
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + key },
          body: JSON.stringify({ ...event, context: { id: distinct_id }, timestamp: Date.parse(timestamp) }),
        })
        text = await response.text()
        if (!response.ok) return { status: response.status, text, ms: performance.now() - start }
      }
      return { status: 200, text, ms: performance.now() - start }
    } catch (error) {
      return { status: 0, text: String(error), ms: performance.now() - start }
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
    let status = 0,
      files: number | null = null
    const client = makeSql(
      { accountId: account, bucketName: bucket.join("_"), name: warehouse },
      async (_, query, signal) => {
        const response = await fetch(url, {
          method: "POST",
          signal,
          redirect: "error",
          headers: { Authorization: "Bearer " + this.sqlToken, "Content-Type": "application/json" },
          body: JSON.stringify({ warehouse, query }),
        })
        status = response.status
        return response
      },
    )
    try {
      const { rows, usage } = await Effect.runPromise(
        client.queryBounded(productSql(statement), {
          maxRows: 10000,
          timeout: 120000,
          onUsage: (payload) => {
            files =
              counter(
                (payload as { result: { metrics?: { files_scanned?: number } } }).result.metrics
                  ?.files_scanned,
              ) ?? null
          },
        }),
      )
      result = answer(status, { ok: true, rows, bytes: usage.bytesScanned ?? null, files })
    } catch (error) {
      result = answer(status, { error: String(error) })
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

  async flush(project: ProjectName) {
    const result = await this.flags<{ lanes: unknown[] }>(project, "exports", { op: "flush" })
    return result.status === 200 && !result.body.lanes.length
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
    await this.flush(project)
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

  async fold(project: ProjectName) {
    const states: string[] = []
    const finished = await this.until(this.sizes.foldMinutes, async () => {
      const drained = await this.flush(project)
      states.push(drained ? "idle" : "pending")
      return drained
    })
    return { finished: !!finished, states }
  }
}
