import * as Effect from "effect/Effect"
import { check, StudioError } from "@waystone/core/studioSql"
import { listenerPartition } from "./listenerIncremental.js"
import type { Command } from "./listenerIndex.js"
import type { Row } from "@waystone/core/studio"
import {
  basin,
  chain,
  extract,
  headKey,
  last,
  lakeOperation,
  nextGeneration,
  quote,
  scope,
  signature,
  stage,
  type Head,
  type Job,
  type LakeConfig,
  type LakeEnv,
  type Pending,
  type State,
} from "./lake.js"

const runKey = "lake/listeners/run"
const pageKey = "lake/listeners/page"
const sessionKey = "lake/listeners/session"
const listenerFailure = () =>
  new StudioError("Listener refresh paused. Last verified generation retained.", 502)
const buckets = 16
const bucketName = (n: number) => String(n).padStart(2, "0")
const bucket = (key: string) => bucketName(listenerPartition(key, buckets))
type Group = { inputs: string[]; outputs: string[] }
type Partitions = NonNullable<Head["partitions"]>
type Run = {
  id: string
  session: string
  full: boolean
  started: number
  jobs: Record<string, Job>
  phase: "start" | "source" | "finish" | "refresh" | "plan" | "output" | "verify" | "ack"
  i: number
  parts: Record<string, Partitions>
  compact: Record<string, number[]>
  segment: number
  error?: boolean
}
export function groupFor(config: LakeConfig, name: string): Group | undefined {
  const outputs = Object.keys(config.datasets).filter((n) => config.datasets[n].kind === "listener")
  const first = config.datasets[outputs[0]]
  if (first?.kind !== "listener" || (!first.inputs.includes(name) && !outputs.includes(name))) return
  return { inputs: first.inputs, outputs }
}

export function scheduledDatasets(config: LakeConfig) {
  return Object.keys(config.datasets).filter((n) => {
    const group = groupFor(config, n)
    return !group || group.inputs[0] === n
  })
}

// One matched set of sources per environment. Both outputs derive from the
// same pinned batch, without waiting for an intermediate Iceberg round trip.
export function validateListeners(config: LakeConfig) {
  const outputs = Object.values(config.datasets).filter((s) => s.kind === "listener")
  if (!outputs.length) return
  const first = outputs[0]
  const message = "Listener outputs must share the four source profiles and a refresh cadence"
  check(new Set(outputs.map((o) => o.model)).size === outputs.length, message)
  const sources = first.inputs.map((n) => config.datasets[n])
  check(
    sources.length === 4 &&
      sources.every((s) => s.profile && s.everyMinutes === first.everyMinutes) &&
      new Set(sources.map((s) => s.profile)).size === 4,
    message,
  )
  for (const out of outputs)
    check(
      out.everyMinutes === first.everyMinutes && JSON.stringify(out.inputs) === JSON.stringify(first.inputs),
      message,
    )
}

export const listenerState = {
  clear(state: State) {
    for (const key of [runKey, pageKey, sessionKey]) state.delete(key)
  },
  info(state: State, name: string) {
    const run = state.get<Run>(runKey)
    const job = run?.jobs[name]
    if (run && job)
      return { offset: job.offset, complete: run.phase === "verify" || run.phase === "ack", error: run.error }
  },
}

type Batch = { rows: Row[]; deleted: string[]; next?: string }
export class ListenerRun {
  private readonly names: string[]
  constructor(
    private state: State,
    private bindings: LakeEnv,
    private config: LakeConfig,
    private env: string,
    private group: Group,
    private current: () => boolean,
  ) {
    this.names = [...group.inputs, ...group.outputs]
  }
  private readonly verifyEpoch = lakeOperation(() =>
    check(this.current(), "Iceberg state invalidated by erasure", 409),
  )
  private head(name: string) {
    return this.state.get<Head>(headKey(name))
  }
  private send<T = boolean>(run: Run, command: Command) {
    return Effect.gen({ self: this }, function* () {
      const ns = this.bindings.LISTENER_INDEX
      if (!ns) return yield* Effect.fail(new StudioError("Listener index not configured", 503))
      const res = yield* Effect.tryPromise({
        try: (signal) =>
          ns.get(ns.idFromName(this.env)).fetch("https://index.internal/", {
            method: "POST",
            signal,
            body: JSON.stringify({
              session: run.session,
              now: run.started,
              cold: run.full,
              models: this.group.outputs.map((n) => {
                const s = this.config.datasets[n]
                check(s.kind === "listener", "Missing listener output")
                return s.model
              }),
              command,
            }),
          }),
        catch: listenerFailure,
      })
      if (!res.ok) return yield* Effect.fail(new StudioError("Listener index update unavailable", 503))
      const result = yield* Effect.tryPromise({ try: () => res.json<T>(), catch: listenerFailure })
      yield* this.verifyEpoch
      return result
    })
  }
  private begin(manual: boolean, reset: boolean): Run | undefined {
    const started = Date.now()
    const session = this.state.get<string>(sessionKey)
    const full = reset || !session || this.names.some((n) => this.head(n)?.hash !== signature(this.config, n))
    const primary = this.group.outputs[0]
    if (
      !full &&
      !manual &&
      started - this.head(primary)!.at < this.config.datasets[primary].everyMinutes * 60000
    )
      return
    const jobs: Record<string, Job> = {}
    for (const n of this.names) {
      const old = full ? undefined : this.head(n)
      jobs[n] = {
        generation: nextGeneration(old),
        hash: signature(this.config, n),
        since: old?.watermark,
        started,
        pages: 0,
        offset: 0,
        inputs: {},
      }
    }
    const run: Run = {
      id: crypto.randomUUID(),
      started,
      session: full ? crypto.randomUUID() : session,
      full,
      jobs,
      i: 0,
      phase: "start",
      parts: {},
      compact: {},
      segment: -1,
    }
    this.state.delete(pageKey)
    this.state.put(runKey, run)
    return run
  }
  private readonly plan = Effect.fn("ListenerRun.plan")({ self: this }, function* (run: Run, name: string) {
    const source = this.config.datasets[name]
    if (source.kind !== "listener") return yield* Effect.fail(new StudioError("Missing listener output"))
    const parts: Partitions = run.full ? {} : structuredClone(this.head(name)?.partitions ?? {})
    run.parts[name] = parts
    const dirty = run.full
      ? []
      : yield* this.send<number[]>(run, { op: "partitions", model: source.model, count: buckets })
    // Amortize rewrites against changed rows, not the number of refreshes.
    const compact = dirty
      .filter((i) => {
        const p = parts[bucketName(i)]
        return p && p.writes >= Math.max(p.size, source.compactAfterRows ?? 8192)
      })
      .sort((a, b) => parts[bucketName(b)].writes - parts[bucketName(a)].writes)
      .slice(0, 1)
    for (const i of compact) parts[bucketName(i)] = { start: run.jobs[name].generation, size: 0, writes: 0 }
    run.compact[name] = compact
    run.segment = -1
    run.phase = "output"
  })
  private readonly output = Effect.fn("ListenerRun.output")(
    { self: this },
    function* (run: Run, name: string) {
      const source = this.config.datasets[name],
        job = run.jobs[name]
      if (source.kind !== "listener") return yield* Effect.fail(new StudioError("Missing listener output"))
      const partition =
        run.segment < 0 ? undefined : { index: run.compact[name][run.segment], count: buckets }
      const batch = yield* this.send<Batch>(run, {
        op: "read",
        model: source.model,
        after: job.cursor ?? "",
        full: run.full || !!partition,
        partition,
      })
      const include = (k: string) =>
        partition !== undefined || !run.compact[name].includes(listenerPartition(k, buckets))
      return {
        snapshot: job.generation,
        delta: !run.full,
        base: job.since,
        rows: batch.rows.filter((r) => include(String(r[source.key]))),
        deleted: batch.deleted.filter(include),
        next: batch.next,
      }
    },
  )
  private readonly page = Effect.fn("ListenerRun.page")({ self: this }, function* (run: Run, name: string) {
    const source = this.config.datasets[name],
      job = run.jobs[name]
    let pending = this.state.get<Pending>(pageKey)
    if (!pending) {
      const data =
        source.kind === "listener"
          ? yield* this.output(run, name)
          : yield* extract({ env: this.env, config: this.config, source, bindings: this.bindings, job })
      yield* this.verifyEpoch
      pending = yield* lakeOperation(() => stage(this.env, name, source, job, data))
      if (source.kind === "listener")
        for (const r of pending.records) r.row_key = bucket(r.row_key) + "/" + r.row_key
      this.state.put(pageKey, pending)
    }
    if (pending.records.length) {
      if (source.kind !== "listener") {
        const rows: Row[] = [],
          deleted: string[] = []
        for (const r of pending.records)
          if (r.deleted) deleted.push(r.row_key)
          else rows.push(JSON.parse(r.payload_json))
        yield* this.send(run, { op: "ingest", profile: source.profile!, generation: run.id, rows, deleted })
      }
      const records = pending.records
      yield* Effect.tryPromise({ try: () => this.bindings.DATASETS!.send(records), catch: listenerFailure })
      yield* this.verifyEpoch
      if (source.kind === "listener") {
        for (const r of pending.records) {
          const p = (run.parts[name][r.row_key.slice(0, 2)] ??= { size: 0, writes: 0 })
          if (run.full || run.segment >= 0) p.size++
          else p.writes++
        }
      }
    }
    const after = pending.after
    run.jobs[name] = after
    if (after.complete) {
      if (source.kind !== "listener") run.phase = "finish"
      else if (run.segment + 1 < run.compact[name].length) {
        run.segment++
        after.complete = false
        after.cursor = undefined
        after.recent = []
      } else if (++run.i === this.group.outputs.length) {
        run.phase = Object.values(run.jobs).some((job) => job.offset) ? "verify" : "ack"
        run.i = 0
      } else run.phase = "plan"
    }
    this.state.put(runKey, run)
    this.state.delete(pageKey)
  })
  private publish(run: Run) {
    const published = Date.now()
    const heads: Record<string, Head> = {}
    for (const n of this.names) {
      const job = run.jobs[n],
        source = this.config.datasets[n]
      heads[n] = {
        ...chain(this.head(n), job, !!run.compact[n]?.length),
        watermark: job.snapshot!,
        at: run.started,
        published,
        hash: job.hash,
        mode: job.delta ? "incremental" : "full",
        rowsPublished: job.offset,
        partitions: run.parts[n],
        compacted: run.compact[n]?.length,
        inputs:
          source.kind === "listener" ? Object.fromEntries(source.inputs.map((i) => [i, last(heads[i])])) : {},
      }
    }
    // One synchronous storage write group publishes all dependent heads.
    for (const [name, h] of Object.entries(heads)) this.state.put(headKey(name), h)
    this.state.put(sessionKey, run.session)
    this.state.delete(runKey)
    return published - run.started > (this.config.datasets[this.group.outputs[0]].everyMinutes + 5) * 60000
      ? "stale"
      : "ready"
  }
  readonly step = Effect.fn("ListenerRun.step")({ self: this }, function* (manual: boolean, reset: boolean) {
    const run = yield* lakeOperation(() => {
      check(this.bindings.DATASETS, "Missing dataset stream", 503)
      const run = (!reset && this.state.get<Run>(runKey)) || this.begin(manual, reset)
      if (!run) return
      check(
        this.names.length === Object.keys(run.jobs).length &&
          this.names.every((n) => run.jobs[n]?.hash === signature(this.config, n)),
        "Restart the listener backfill after changing a definition",
        409,
      )
      run.error = false
      return run
    })
    if (!run) return "ready"
    return yield* this.advance(run).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          if (!this.current()) return
          run.error = true
          this.state.put(runKey, run)
        }),
      ),
    )
  })
  private readonly advance = Effect.fn("ListenerRun.advance")({ self: this }, function* (run: Run) {
    const { inputs, outputs } = this.group
    for (let i = 0; i < 16; i++) {
      const input = inputs[run.i],
        output = outputs[run.i]
      switch (run.phase) {
        case "start":
          yield* this.send(run, { op: "start", reset: run.full })
          run.phase = "source"
          break
        case "source":
          yield* this.page(run, input)
          continue
        case "finish": {
          const job = run.jobs[input]
          if (
            yield* this.send(run, {
              op: "finish",
              profile: this.config.datasets[input].profile!,
              generation: run.id,
              full: !job.delta,
            })
          ) {
            if (++run.i === inputs.length) {
              run.i = 0
              run.phase = "refresh"
            } else run.phase = "source"
          }
          break
        }
        case "refresh":
          if (yield* this.send(run, { op: "refresh" })) run.phase = "plan"
          break
        case "plan":
          yield* this.plan(run, output)
          break
        case "output":
          yield* this.page(run, output)
          continue
        case "verify": {
          const name = this.names[run.i],
            job = run.jobs[name]
          if (job.offset) {
            const [proof] = yield* basin(
              this.config,
              `SELECT COUNT(DISTINCT ordinal) AS received FROM waymark.datasets
                WHERE ${scope(this.env, name)} AND generation=${quote(job.generation)}
                AND ordinal>=0 AND ordinal<${job.offset}`,
            )
            yield* this.verifyEpoch
            if (Number(proof?.received) !== job.offset) {
              this.state.put(runKey, run)
              return "verifying"
            }
          }
          if (++run.i === this.names.length) {
            run.phase = "ack"
            run.i = 0
          }
          break
        }
        case "ack": {
          const source = this.config.datasets[output]
          if (source.kind !== "listener")
            return yield* Effect.fail(new StudioError("Missing listener output"))
          if ((yield* this.send(run, { op: "ack", model: source.model })) && ++run.i === outputs.length)
            return this.publish(run)
          break
        }
      }
      yield* this.verifyEpoch
      this.state.put(runKey, run)
    }
    return run.phase === "verify" ? "verifying" : "staging"
  })
}
