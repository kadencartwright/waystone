import { WorkerEntrypoint } from "cloudflare:workers"
import { Data, Effect } from "effect"

type Env = { TOKEN: string; ORIGIN: string }
class LocalBasinError extends Data.TaggedError("LocalBasinError")<{ status: number }> {}

const post = Effect.fn("LocalBasin.post")(function* (env: Env, path: string, body: string) {
  const response = yield* Effect.tryPromise({
    try: (signal) =>
      fetch(env.ORIGIN + path, {
        signal,
        method: "POST",
        redirect: "manual",
        body,
        headers: { Authorization: "Bearer " + env.TOKEN, "Content-Type": "application/json" },
      }),
    catch: () => new LocalBasinError({ status: 503 }),
  })
  if (!response.ok) return yield* Effect.fail(new LocalBasinError({ status: response.status }))
  return response
})

// The native pipeline and this local RPC entrypoint expose the same send(rows) contract.
export class Stream extends WorkerEntrypoint<Env, { table: string }> {
  send(rows: unknown[]) {
    return Effect.runPromise(
      post(this.env, "/append/" + this.ctx.props.table, JSON.stringify(rows)).pipe(Effect.asVoid),
    )
  }
}

export default {
  fetch(request: Request, env: Env) {
    if (request.method !== "POST" || request.headers.get("Authorization") !== "Bearer " + env.TOKEN)
      return new Response(null, { status: 403 })
    return Effect.runPromise(
      Effect.tryPromise(() => request.text()).pipe(
        Effect.flatMap((body) => post(env, "/query", body)),
        Effect.catch((error) =>
          Effect.succeed(
            new Response(null, { status: error instanceof LocalBasinError ? error.status : 400 }),
          ),
        ),
      ),
    )
  },
}
