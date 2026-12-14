import { useEffect, useState } from "react"
import { Check, Link2, RotateCcw, Shield, Trash2 } from "lucide-react"
import { Alert, Modal, ResourceState, errorText } from "./ui"
import { post, useAction, type Board, type StudioProps } from "./studio-ui"
import { definition } from "./dashboard-editor"

type DialogProps = StudioProps & { board: Board; close: () => void }
const url = (env: string, hash: string, external = false) => {
  const link = new URL(external ? "/shared" : location.pathname, location.origin)
  link.searchParams.set("env", env)
  link.hash = hash
  return link.href
}

function CopyField({ label, value }: { label: string; value: string }) {
  const [copied, copy] = useState("")
  const [fallback, show] = useState(false)
  return (
    <>
      <div className="inline bottom">
        <label className="grow">
          {label}
          <input readOnly onFocus={(e) => e.target.select()} value={value} />
        </label>
        <button
          type="button"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(value)
              copy(value)
            } catch {
              show(true)
            }
          }}
        >
          {copied === value ? (
            <>
              <Check />
              Copied
            </>
          ) : (
            <>
              <Link2 />
              Copy
            </>
          )}
        </button>
      </div>
      {fallback && <small>Select the field and copy its contents.</small>}
    </>
  )
}

export function ShareDialog({ session, catalog, board, reload, close }: DialogProps) {
  const { name, version: expected } = board
  const { busy, error, run } = useAction()
  const [password, protect] = useState("")
  const [expiry, expire] = useState("")
  const [token, setToken] = useState("")
  const [shared, mark] = useState(board.shared)
  const [viewers, setViewers] = useState(board.viewers ?? [])
  const [editors, setEditors] = useState(board.editors ?? [])
  const [access, setAccess] = useState(board.access ?? "team")
  const external = url(session.env, "share/" + token, true)
  const restricted = board.tiles.some((item) => item.environment)
  return (
    <Modal title="Share dashboard" label={board.title} close={() => !busy && close()}>
      <div className="modal-body stack">
        <CopyField label="Team link" value={url(session.env, "studio/" + name)} />
        {catalog.admin && !restricted ? (
          <>
            <details>
              <summary>
                <Shield />
                Manage team access
              </summary>
              <form
                className="stack dashboard-access"
                onSubmit={(e) => {
                  e.preventDefault()
                  void run(async () => {
                    await post(session, {
                      op: "dashboard",
                      dashboard: { ...definition(board), access, viewers, editors },
                      expected,
                    })
                    reload()
                    close()
                  })
                }}
              >
                <label>
                  General access
                  <select value={access} onChange={(e) => setAccess(e.target.value as typeof access)}>
                    <option value="team">Anyone on the team</option>
                    <option value="private">Admins and invited members</option>
                  </select>
                </label>
                {catalog.members?.map(({ name, id }) => (
                  <label key={id}>
                    {name}
                    <select
                      value={editors.includes(id) ? "edit" : viewers.includes(id) ? "view" : ""}
                      onChange={(e) => {
                        setEditors([
                          ...editors.filter((member) => member !== id),
                          ...(e.target.value === "edit" ? [id] : []),
                        ])
                        setViewers([
                          ...viewers.filter((member) => member !== id),
                          ...(e.target.value === "view" ? [id] : []),
                        ])
                      }}
                    >
                      <option value="">{access === "team" ? "View via team" : "No invite"}</option>
                      <option value="view">Can view</option>
                      <option value="edit">Can edit layout and notes</option>
                    </select>
                  </label>
                ))}
                {shared && <Alert>Saving access revokes the current external link.</Alert>}
                <button className="start" disabled={busy}>
                  Save access
                </button>
              </form>
            </details>
            <h3>External link and embed</h3>
            <p>
              Recipients can see the saved results without a team account. Editing this dashboard or creating
              a new link revokes the previous link.
            </p>
            {shared && (
              <div className="stack">
                {token ? (
                  <>
                    <CopyField label="External link" value={external} />
                    <CopyField
                      label="Embed code"
                      value={
                        '<iframe src="' +
                        external +
                        '" title="Waystone dashboard" width="100%" height="740" loading="lazy"></iframe>'
                      }
                    />
                    <small>Copy these before closing. The link is only shown once.</small>
                  </>
                ) : (
                  <small>An external link is active.</small>
                )}
                <button
                  className="danger start"
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      await post(session, { op: "dashboardUnshare", name, expected })
                      setToken("")
                      mark(false)
                      reload()
                    })
                  }
                >
                  Revoke external link
                </button>
              </div>
            )}
            {!token && (
              <form
                className="stack"
                onSubmit={(e) => {
                  e.preventDefault()
                  void run(async () => {
                    const { token } = await post<{ token: string }>(session, {
                      op: "dashboardShare",
                      name,
                      expected,
                      password: password || undefined,
                      expiresAt: expiry ? new Date(expiry).getTime() : undefined,
                    })
                    setToken(token)
                    mark(true)
                    protect("")
                    reload()
                  })
                }}
              >
                <label>
                  Password (optional)
                  <input
                    type="password"
                    autoComplete="new-password"
                    minLength={8}
                    placeholder="At least 8 characters"
                    value={password}
                    onChange={(e) => protect(e.target.value)}
                  />
                </label>
                <label>
                  Expires at (optional, local time)
                  <input type="datetime-local" value={expiry} onChange={(e) => expire(e.target.value)} />
                </label>
                <button className="primary start" disabled={busy}>
                  {shared ? "Replace external link" : "Create external link"}
                </button>
              </form>
            )}
          </>
        ) : (
          <small>
            {restricted
              ? "Only owners can open this cross-environment dashboard."
              : "Only signed-in members with access can open this link."}
          </small>
        )}
        {error && <Alert>{error}</Alert>}
      </div>
    </Modal>
  )
}

export function HistoryDialog({ session, board, reload, close }: DialogProps) {
  type Revision = Board & { author?: string }
  const [versions, setVersions] = useState<Revision[]>()
  const [failure, report] = useState("")
  const [attempt, retry] = useState(0)
  const { name, version: expected } = board
  const { busy, error, run } = useAction()
  useEffect(() => {
    const controller = new AbortController()
    report("")
    post<{ versions: Revision[] }>(session, { op: "dashboardHistory", name }, controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setVersions(data.versions)
      },
      (err) => {
        if (!controller.signal.aborted) report(errorText(err))
      },
    )
    return () => controller.abort()
  }, [name, session, attempt])
  return (
    <Modal title="Version history" label={board.title} close={() => !busy && close()}>
      <div className="modal-body stack">
        <p>
          Restore an earlier revision as a new version. This keeps current team permissions and revokes the
          active external link.
        </p>
        {versions ? (
          versions.map((version) => (
            <div className="between studio-wrap" key={version.version}>
              <div className="dashboard-description stack">
                <strong>
                  v{version.version} · {version.title}
                  {version.archived && " · Archived"}
                </strong>
                <small>
                  {new Date(version.createdAt).toLocaleString()} · {version.tiles.length} tiles
                  {version.author && " · " + version.author}
                </small>
              </div>
              {version.version === board.version ? (
                <span className="badge">Current</span>
              ) : (
                !version.archived && (
                  <button
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        await post(session, {
                          op: "dashboardRestore",
                          name,
                          version: version.version,
                          expected,
                        })
                        reload()
                        close()
                      })
                    }
                  >
                    <RotateCcw />
                    Restore v{version.version}
                  </button>
                )
              )}
            </div>
          ))
        ) : (
          <ResourceState error={failure} retry={() => retry((v) => v + 1)} />
        )}
        {error && <Alert>{error}</Alert>}
      </div>
      {!board.archived && (
        <footer>
          <button
            className="danger"
            disabled={busy}
            onClick={() => {
              if (
                confirm(
                  "Move this dashboard to the archive and revoke its external link? You can restore it from history.",
                )
              )
                void run(async () => {
                  await post(session, { op: "dashboardDelete", name, expected })
                  reload()
                  close()
                })
            }}
          >
            <Trash2 />
            Archive dashboard
          </button>
        </footer>
      )}
    </Modal>
  )
}

export function ArchiveDialog({
  session,
  boards,
  reload,
  close,
}: Pick<DialogProps, "session" | "reload" | "close"> & { boards: Board[] }) {
  const [selected, choose] = useState(new Set<string>())
  const { busy, error, run } = useAction()
  const limit = 100
  return (
    <Modal title="Archive dashboards" close={() => !busy && close()}>
      <div className="stack modal-body">
        <p>
          Archived dashboards leave the team list and their external links expire. You can recover each one
          from its revision history.
        </p>
        <label className="dashboard-check">
          <input
            type="checkbox"
            checked={selected.size === Math.min(boards.length, limit)}
            onChange={(e) =>
              choose(new Set(e.target.checked ? boards.slice(0, limit).map((b) => b.name) : []))
            }
          />
          {boards.length > limit ? "Select first " + limit : "Select all matching dashboards"}
        </label>
        {boards.map((b) => (
          <label key={b.name} className="dashboard-check">
            <input
              type="checkbox"
              checked={selected.has(b.name)}
              disabled={selected.size >= limit && !selected.has(b.name)}
              onChange={(e) => {
                const next = new Set(selected)
                if (e.target.checked) next.add(b.name)
                else next.delete(b.name)
                choose(next)
              }}
            />
            {b.title} · v{b.version}
          </label>
        ))}
      </div>
      <footer>
        {error && <Alert>{error}</Alert>}
        <button
          type="button"
          className="danger"
          disabled={busy || !selected.size}
          onClick={() => {
            if (!confirm("Archive " + selected.size + " dashboards and revoke their external links?")) return
            void run(async () => {
              await post(session, {
                op: "dashboardArchive",
                boards: boards
                  .filter((b) => selected.has(b.name))
                  .map((b) => ({ name: b.name, expected: b.version })),
              })
              reload()
              close()
            })
          }}
        >
          Archive selected ({selected.size})
        </button>
        <button type="button" disabled={busy} onClick={close}>
          Cancel
        </button>
      </footer>
    </Modal>
  )
}
