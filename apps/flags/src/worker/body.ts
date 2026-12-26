import { BoundedUpload } from "@alchemy.run/cloudflare/Workers/BoundedUpload"
import * as Effect from "effect/Effect"

export const cancel = (stream: { cancel(): Promise<void> }) =>
  Effect.tryPromise(() => stream.cancel()).pipe(Effect.ignore)

export const readUpload = (request: Request, budget: { bytes: number }) =>
  BoundedUpload(request, { compressed: budget.bytes, expanded: budget.bytes }).pipe(
    Effect.mapError(({ status }) => (status === 413 ? ("oversized" as const) : ("decode" as const))),
    Effect.tap((text) =>
      Effect.sync(() => {
        budget.bytes -= new TextEncoder().encode(text).length
      }),
    ),
  )

// Fetch has already decoded response bodies. Share the remaining budget across pages.
export const readText = (body: ReadableStream<Uint8Array>, budget: { bytes: number }) =>
  readUpload({ body, headers: new Headers() } as Request, budget)
