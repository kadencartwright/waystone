import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"

export const cancel = (stream: { cancel(): Promise<void> }) =>
  Effect.tryPromise(() => stream.cancel()).pipe(Effect.ignore)

// Enforce the budget on the decoded stream, including compressed responses.
// Release the reader on every exit, including interrupted or timed out reads.
export function readText(body: ReadableStream<Uint8Array>, budget: { bytes: number }) {
  return Effect.acquireUseRelease(
    Effect.try({ try: () => body.getReader(), catch: () => "decode" as const }),
    (reader) =>
      Effect.gen(function* () {
        const decoder = new TextDecoder("utf-8", { fatal: true })
        let text = ""
        for (;;) {
          const { done, value } = yield* Effect.tryPromise({
            try: () => reader.read(),
            catch: () => "decode" as const,
          })
          if (!done && (budget.bytes -= value.byteLength) < 0) return yield* Effect.fail("oversized" as const)
          text += yield* Effect.try({
            try: () => (done ? decoder.decode() : decoder.decode(value, { stream: true })),
            catch: () => "decode" as const,
          })
          if (done) return text
        }
      }),
    (reader, exit) => {
      const release = Effect.sync(() => reader.releaseLock())
      return Exit.isSuccess(exit) ? release : cancel(reader).pipe(Effect.ensuring(release))
    },
  )
}
