import * as Data from "effect/Data"
import * as Effect from "effect/Effect"
import { cancel, readText } from "./body.js"

// Keep the domain error free of signed URLs, credentials and response bodies.
export class WarehouseReadError extends Data.TaggedError("WarehouseReadError")<{
  readonly reason: "transport" | "http" | "empty" | "oversized" | "decode" | "incomplete" | "timeout"
  readonly status?: number
  readonly retryable?: boolean
}> {}

type Budget = { bytes: number }

// Only retry an idempotent read before consuming any of its response.
export const warehouseResponse = Effect.fn("Warehouse.readText")(function* (
  url: URL,
  init: RequestInit,
  options: { binding?: Fetcher; retry?: boolean } = {},
) {
  const response = yield* Effect.tryPromise({
    try: (signal) => {
      const request = { ...init, headers: new Headers(init.headers), redirect: "manual" as const, signal }
      return options.binding ? options.binding.fetch(url, request) : fetch(url, request)
    },
    catch: () => new WarehouseReadError({ reason: "transport", retryable: true }),
  }).pipe(
    Effect.flatMap((response) => {
      if (response.status === 200) return Effect.succeed(response)
      const error = new WarehouseReadError({
        reason: "http",
        status: response.status,
        retryable: response.status >= 500 && !response.headers.has("Retry-After"),
      })
      return response.body
        ? cancel(response.body).pipe(Effect.andThen(Effect.fail(error)))
        : Effect.fail(error)
    }),
    Effect.retry({ times: options.retry ? 1 : 0, while: (error) => error.retryable === true }),
  )
  if (!response.body) return yield* Effect.fail(new WarehouseReadError({ reason: "empty" }))
  return response
})

export const readWarehouseText = Effect.fn("Warehouse.readText")(function* (
  url: URL,
  init: RequestInit,
  budget: Budget,
  options: { binding?: Fetcher; retry?: boolean } = {},
) {
  const response = yield* warehouseResponse(url, init, options)
  return yield* readText(response.body!, budget).pipe(
    Effect.mapError((reason) => new WarehouseReadError({ reason })),
  )
})
