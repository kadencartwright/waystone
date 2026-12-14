import { Component, Mount } from "@effect/ui"
import { Cause, Effect, Layer, Option, Scheduler } from "effect"

export const failureMessage = (cause: Cause.Cause<Error>) =>
  Option.match(Cause.findErrorOption(cause), {
    onSome: (error) => error.message,
    onNone: () => "Something went wrong. Try again.",
  })

export const validateInput = <A>(parse: () => A) =>
  Effect.try({ try: parse, catch: (cause) => (cause instanceof Error ? cause : new Error("Invalid input")) })

export const copyText = (text: string, fallback: string) =>
  Effect.tryPromise({ try: () => navigator.clipboard.writeText(text), catch: () => new Error(fallback) })

export const SelectText = Mount.make("SelectText", {}, (node: HTMLInputElement | HTMLTextAreaElement) => {
  const select = () => node.select()
  return Effect.acquireUseRelease(
    Effect.sync(() => node.addEventListener("focus", select)),
    () => Effect.never,
    () => Effect.sync(() => node.removeEventListener("focus", select)),
  ).pipe(Effect.as(Component.noop))
})

export function start(app: Layer.Layer<never>) {
  // Commit input changes before the next browser event, including a form submission.
  const scheduler = new Scheduler.MixedScheduler("async", (flush) => {
    let pending = true
    queueMicrotask(() => {
      if (pending) flush()
    })
    return () => {
      pending = false
    }
  })
  return Effect.runFork(Layer.launch(app).pipe(Effect.provideService(Scheduler.Scheduler, scheduler)))
}
