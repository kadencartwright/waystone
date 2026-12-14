import { useEffect, useState } from "react"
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

export async function request<T>(
  session: Session,
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  method = body === undefined ? "GET" : "PUT",
): Promise<T> {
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
}

export function useResource<T>(session: Session, path: string) {
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{ data?: T; error?: string }>({})
  useEffect(() => {
    const controller = new AbortController()
    setResult({})
    request<T>(session, path, undefined, controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setResult({ data })
      },
      (error) => {
        if (!controller.signal.aborted) setResult({ error: error.message })
      },
    )
    return () => controller.abort()
  }, [session, path, attempt])
  return { ...result, retry: () => setAttempt((a) => a + 1) }
}
