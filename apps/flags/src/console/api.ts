import { Data, Effect } from "effect"
import type { Screen } from "./screen"
import type { Config } from "../core/types.js"

export type Access = {
  actor: { id: string; name: string; role: "owner" | "admin" | "editor" | "reviewer" | "viewer" }
  requireApproval: boolean
}
export type Session = { token: string; env: string }
export type Snapshot = { version: number; config: Config }
export type Revision = {
  version: number
  message: string
  createdAt: string
  publisher?: string
  author?: string
  reviewId?: string
}

export class RequestError extends Data.TaggedError("RequestError")<{
  readonly message: string
  readonly status?: number
}> {}

// Keep the browser request and body read inside one interruptible boundary.
// Unmounting the owner cancels fetch even after headers have arrived.
export function request<T>(
  session: Session,
  path: string,
  body?: unknown,
  method: "GET" | "PUT" | "POST" = body === undefined ? "GET" : "PUT",
): Effect.Effect<T, RequestError> {
  return Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(`/v1/${encodeURIComponent(session.env)}/${path}`, {
        signal,
        method,
        cache: "no-store",
        redirect: "error",
        headers: {
          Authorization: `Bearer ${session.token}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      const payload: unknown = await response.json()
      if (!response.ok) {
        const message =
          payload && typeof payload === "object" && "error" in payload && typeof payload.error === "string"
            ? payload.error
            : `Request failed (${response.status})`
        throw new RequestError({ status: response.status, message })
      }
      return payload as T
    },
    catch: (cause) =>
      cause instanceof RequestError
        ? cause
        : new RequestError({
            message:
              cause instanceof SyntaxError
                ? "Unexpected response from the server."
                : "Unable to reach the server. Check your connection and retry.",
          }),
  })
}

type ResourceFields<T> = { resourceAttempt: number; resourceResult: { data?: T; error?: string } }
export function getResource<T>(
  ui: Pick<Screen<ResourceFields<T>>, "bind" | "effect">,
  session: Session,
  path: string,
) {
  const [attempt, setAttempt] = ui.bind("resourceAttempt")
  const [result, setResult] = ui.bind("resourceResult")
  ui.effect(
    "resource",
    Effect.gen(function* () {
      setResult({})
      yield* request<T>(session, path).pipe(
        Effect.match({
          onSuccess: (data) => setResult({ data }),
          onFailure: (error) => setResult({ error: error.message }),
        }),
      )
    }),
    [session, path, attempt],
  )
  return { ...result, retry: () => setAttempt((a) => a + 1) }
}
