import { Effect } from "effect"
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

export function requestEffect<T>(
  session: Session,
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "PUT",
) {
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
      const payload = (await response.json()) as T & { error?: string }
      if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`)
      return payload
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  })
}

export function request<T>(
  session: Session,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  method?: string,
): Promise<T> {
  return Effect.runPromise(requestEffect<T>(session, path, body, method), { signal })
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
      yield* requestEffect<T>(session, path).pipe(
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
