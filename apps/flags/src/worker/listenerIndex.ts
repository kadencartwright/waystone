import * as Effect from "effect/Effect"
import { ListenerIncremental, type ListenerModel } from "./listenerIncremental.js"
import type { ListenerProfile } from "./listenerSources.js"
import type { Row } from "@waystone/core/studio"

export type Command =
  | { op: "start"; reset: boolean }
  | { op: "ingest"; profile: ListenerProfile; generation: string; rows: Row[]; deleted: string[] }
  | { op: "finish"; profile: ListenerProfile; generation: string; full: boolean }
  | { op: "refresh" }
  | { op: "partitions"; model: ListenerModel; count: number }
  | {
      op: "read"
      model: ListenerModel
      after: string
      full: boolean
      partition?: { index: number; count: number }
    }
  | { op: "ack"; model: ListenerModel }

type IndexRequest = { session: string; now: number; cold: boolean; models: ListenerModel[]; command: Command }

// Internal binding only. Separate the working index from the 90-day Studio
// store. No serving reads depend on this database, only publication does.
export class ListenerIndex {
  private engine?: ListenerIncremental
  private mode?: string
  constructor(private state: DurableObjectState) {}
  fetch(request: Request) {
    return Effect.runPromise(
      Effect.tryPromise(() => request.json<IndexRequest>()).pipe(
        Effect.map((input) => this.execute(input)),
        Effect.catch(() => Effect.succeed(new Response(null, { status: 400 }))),
      ),
      { signal: request.signal },
    )
  }
  private execute({ session, now, cold, models, command }: IndexRequest) {
    const mode = JSON.stringify([cold, models])
    if (!this.engine || this.mode !== mode) {
      this.engine = new ListenerIncremental(this.state.storage.sql, "main", cold, models)
      this.mode = mode
    }
    const engine = this.engine
    const store = this.state.storage
    return Response.json(
      store.transactionSync(() => {
        const active = store.kv.get<string>("session")
        if (command.op === "start" && command.reset && active !== session) {
          engine.reset()
          store.kv.put("session", session)
          return true
        }
        if (active !== session) throw Error("Listener index unavailable. Request a full backfill.")
        const c = command
        switch (c.op) {
          case "start":
            return true
          case "ingest":
            engine.ingest(c.profile, c.rows, c.deleted, c.generation, now)
            return true
          case "finish":
            return engine.finish(c.profile, c.generation, c.full, 500, now)
          case "refresh":
            return engine.refresh(now, 500)
          case "partitions":
            return engine.partitions(c.model, c.count)
          case "read":
            return engine.read(c.model, c.after, 500, c.full, c.partition)
          case "ack":
            return engine.ack(c.model, 500)
        }
      }),
    )
  }
}
