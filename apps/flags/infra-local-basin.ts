import { Resource } from "alchemy"
import { CommandExecutor, CommandExecutorLive } from "alchemy/Command"
import * as LocalProvider from "alchemy/Local/LocalProvider"
import { Data, Effect, Layer, Option, Stream, type Redacted } from "effect"

type Properties = {
  warehouse: string
  commitDelayMs: number
  token: Redacted.Redacted<string>
  schemas: Record<string, Record<string, string>>
}

export interface LocalBasin extends Resource<"Waystone.LocalBasin", Properties, { origin: string }> {}
export const LocalBasin = Resource<LocalBasin>("Waystone.LocalBasin")

class BasinStartupError extends Data.TaggedError("BasinStartupError")<{ message: string }> {}

// Alchemy's sidecar owns the catalog process across Worker reloads. It closes
// the process scope when the resource changes or the dev session ends.
export default LocalProvider.make(
  LocalBasin,
  import.meta.url,
  Effect.gen(function* () {
    const { spawn } = yield* CommandExecutor
    return {
      start: Effect.fn("LocalBasin.start")(function* ({ news, invalidate }) {
        const child = yield* spawn({
          command: "uv run --no-project ../../scripts/local-basin.py",
          env: {
            WAREHOUSE: news.warehouse,
            TOKEN: news.token,
            SCHEMAS: JSON.stringify(news.schemas),
            COMMIT_DELAY_MS: String(news.commitDelayMs),
          },
        })
        yield* child.stderr.pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.runForEach((line) => Effect.logInfo(line)),
          Effect.forkScoped,
        )
        const ready = yield* child.stdout.pipe(
          Stream.decodeText,
          Stream.splitLines,
          Stream.runHead,
          Effect.timeout("2 minutes"),
        )
        if (Option.isNone(ready) || !/^http:\/\/127\.0\.0\.1:\d+$/.test(ready.value))
          return yield* new BasinStartupError({
            message: "Local Iceberg did not start on loopback. Check uv and the local catalog.",
          })
        yield* child.exitCode.pipe(Effect.exit, Effect.andThen(invalidate), Effect.forkScoped)
        return { origin: ready.value }
      }),
    } satisfies LocalProvider.LocalProviderSpec<LocalBasin>
  }),
).pipe(Layer.provide(CommandExecutorLive()))
