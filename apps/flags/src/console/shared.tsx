import { useCallback, useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import type { Result } from "../core/studio"
import { request } from "./api"
import { Brand, Alert, errorText } from "./ui"
import type { Board } from "./studio-ui"
import { BoardGrid } from "./dashboard-grid"
import "@fontsource-variable/dm-sans"
import "@fontsource/instrument-serif/latin-400-italic.css"
import "@fontsource/ibm-plex-mono/latin-500.css"
import "./styles.css"
import "./studio.css"
import "./dashboard-layout.css"
import "./shared.css"

const session = {
  env: new URLSearchParams(location.search).get("env") ?? "",
  token: location.hash.match(/^#share\/([a-f0-9]{64})$/)?.[1] ?? "",
}
function Shared() {
  const [board, open] = useState<Board>()
  const [password, enter] = useState("")
  const [error, fail] = useState("")
  const [key, unlock] = useState("")
  const [attempt, retry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    fail("")
    if (!session.token || !/^[a-z][a-z0-9-]{0,47}$/.test(session.env)) {
      fail("Link unavailable")
      return
    }
    request<Board>(session, "shared", { password: key }, controller.signal, "POST").then(
      (b) => {
        if (!controller.signal.aborted) {
          open(b)
          document.title = b.title + " · Waystone"
        }
      },
      (err) => {
        if (!controller.signal.aborted) fail(errorText(err))
      },
    )
    return () => controller.abort()
  }, [key, attempt])
  const load = useCallback(
    (index: number, signal: AbortSignal) =>
      request<Result>(session, "shared", { password: key, index }, signal, "POST"),
    [key],
  )
  return (
    <main className="studio shared-report stack">
      <Brand />
      {board ? (
        <>
          <header>
            <h1>{board.title}</h1>
            {board.description && <p>{board.description}</p>}
          </header>
          <BoardGrid board={board} load={load} />
        </>
      ) : error === "Password required" ? (
        <form
          className="stack card pad"
          onSubmit={(e) => {
            e.preventDefault()
            unlock(password)
            retry((n) => n + 1)
            enter("")
          }}
        >
          <h1>Private dashboard</h1>
          {attempt > 0 && <Alert>Check the password and try again.</Alert>}
          <label>
            Dashboard password
            <input
              type="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(e) => enter(e.target.value)}
            />
          </label>
          <button className="primary">Open dashboard</button>
        </form>
      ) : error ? (
        <Alert>{error}</Alert>
      ) : (
        <p role="status">Opening dashboard…</p>
      )}
    </main>
  )
}
createRoot(document.getElementById("root")!).render(<Shared />)
