import { screen } from "./screen"
import { Archive, Copy, Edit3, History, LayoutDashboard, Pin, PinOff, Plus, Search, Share2 } from "./icons"
import type { Tile } from "../core/studio"
import { Alert } from "./ui"
import { post, ref, type StudioProps } from "./studio-ui"
import { definition, type BoardDraft } from "./dashboard-editor"
import { DashboardView } from "./dashboard-grid"
import { DashboardDelivery } from "./dashboard-delivery"
import { ArchiveDialog, HistoryDialog, ShareDialog } from "./dashboard-sharing"
import "./dashboard-layout.css"

export { DashboardEditor, type BoardDraft } from "./dashboard-editor"
export { BoardGrid } from "./dashboard-grid"

export const Dashboards = screen(
  "Dashboards",
  (
    _: StudioProps & {
      admin: boolean
      dashboard?: string
      select: (name: string) => void
      edit: (draft: BoardDraft) => void
      start: () => void
      inspect: (tile: Tile) => void
    },
  ) => ({
    search: "",
    folder: "",
    scope: "active",
    dialog: undefined as "share" | "history" | "archive" | undefined,
  }),
  (ui, { session, catalog, reload, admin, dashboard, select, edit, start, inspect }) => {
    const [search, find] = ui.bind("search")
    const [folder, inFolder] = ui.bind("folder")
    const [scope, setScope] = ui.bind("scope")
    const [dialog, show] = ui.bind("dialog")
    const { busy, error, run } = ui.action()
    const all = catalog.dashboards.slice().sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned))
    const selected = dashboard
      ? all.find((d) => d.name === dashboard)
      : (all.find((d) => !d.archived) ?? all[0])
    const matches = all.filter(
      (d) =>
        !!d.archived === (scope === "archive") &&
        (scope !== "template" || d.template) &&
        (!folder || folder === d.folder) &&
        [d.name, d.title, d.description, d.folder, ...(d.tags ?? [])].some((part) =>
          part?.toLowerCase().includes(search.trim().toLowerCase()),
        ),
    )
    const board =
      folder || search || scope !== "active" ? (matches.find((d) => d === selected) ?? matches[0]) : selected
    const folders = [...new Set(all.flatMap((d) => (d.folder ? [d.folder] : [])))].sort()
    const clear = () => {
      setScope("active")
      find("")
      inFolder("")
    }
    const create = () => {
      clear()
      edit({})
    }
    if (!all.length)
      return (
        <div className="card empty">
          <div className="tile large">
            <LayoutDashboard />
          </div>
          <h2>No dashboards yet</h2>
          {admin ? (
            <>
              <p>Collect reports, experiment results and notes in a shared workspace.</p>
              <div className="inline studio-wrap">
                {!catalog.queries.length && <button onClick={start}>Build an insight</button>}
                <button className="primary" onClick={create}>
                  <Plus />
                  New dashboard
                </button>
              </div>
            </>
          ) : (
            <p>Dashboards will appear here once an admin shares them with your team.</p>
          )}
        </div>
      )
    const props = { session, catalog, reload, close: () => show(undefined) }
    return (
      <div className="stack">
        <div className="between studio-wrap dashboard-toolbar">
          <select
            aria-label="Dashboard"
            className="studio-picker"
            value={board?.name ?? ""}
            onChange={(e) => select(e.target.value)}
          >
            {!board && (
              <option disabled value="">
                {matches.length ? "Choose a dashboard" : "No matches"}
              </option>
            )}
            {board?.archived && !matches.includes(board) && (
              <option value={board.name}>{board.title} · Archived</option>
            )}
            {matches.map((d) => (
              <option key={d.name} value={d.name}>
                {d.pinned ? "★ " : ""}
                {d.title}
              </option>
            ))}
          </select>
          <div className="inline studio-wrap">
            {board && !board.archived && (
              <>
                <button onClick={() => show("share")}>
                  <Share2 />
                  Share
                </button>
                {admin && !board.tiles.some((item) => item.environment) && (
                  <DashboardDelivery session={session} board={board} />
                )}
                {(admin || board.canEdit) && (
                  <button onClick={() => edit({ board })}>
                    <Edit3 />
                    Edit
                  </button>
                )}
              </>
            )}
            {admin && (
              <button className="primary" onClick={create}>
                <Plus />
                New dashboard
              </button>
            )}
          </div>
        </div>
        <div className="between studio-wrap dashboard-toolbar">
          <div className="inline studio-wrap dashboard-browse">
            <label className="input-icon">
              <Search />
              <input
                type="search"
                aria-label="Search dashboards"
                placeholder="Search dashboards, tags…"
                value={search}
                onChange={(e) => find(e.target.value)}
              />
            </label>
            {!!folders.length && (
              <select aria-label="Folder" value={folder} onChange={(e) => inFolder(e.target.value)}>
                <option value="">All folders</option>
                {folders.map((f) => (
                  <option key={f}>{f}</option>
                ))}
              </select>
            )}
            <select
              value={scope}
              aria-label="Dashboard collection"
              onChange={(e) => setScope(e.target.value)}
            >
              <option value="active">All dashboards</option>
              <option value="template">Templates</option>
              {admin && <option value="archive">Archive</option>}
            </select>
          </div>
          {admin && board && (
            <div className="inline studio-wrap">
              {!board.archived && (
                <>
                  <button
                    className="ghost"
                    title={board.pinned ? "Unpin dashboard" : "Pin dashboard"}
                    disabled={busy}
                    onClick={() =>
                      run(async () => {
                        if (
                          board.shared &&
                          !confirm("Pinning changes this dashboard and revokes its external link. Continue?")
                        )
                          return
                        await post(session, {
                          op: "dashboard",
                          dashboard: { ...definition(board), pinned: !board.pinned },
                          expected: board.version,
                        })
                        select(board.name)
                        reload()
                      })
                    }
                  >
                    {board.pinned ? (
                      <>
                        <PinOff />
                        Unpin
                      </>
                    ) : (
                      <>
                        <Pin />
                        Pin
                      </>
                    )}
                  </button>
                  <button
                    className="ghost"
                    onClick={() => {
                      clear()
                      edit({ copy: board })
                    }}
                  >
                    <Copy />
                    {board.template ? "Use template" : "Duplicate"}
                  </button>
                </>
              )}
              {scope !== "archive" && matches.length > 1 && (
                <button className="ghost" onClick={() => show("archive")}>
                  <Archive />
                  Bulk archive
                </button>
              )}
              <button className="ghost" onClick={() => show("history")}>
                <History />
                History
              </button>
            </div>
          )}
        </div>
        {error && <Alert>{error}</Alert>}
        {!board ? (
          <Alert>
            {search || folder || scope !== "active"
              ? "No dashboards match these filters."
              : "This dashboard is unavailable in this environment."}
          </Alert>
        ) : (
          <>
            {board.archived ? (
              <div className="card empty">
                <Archive />
                <h2>{board.title} is archived</h2>
                <button
                  onClick={() => {
                    select(board.name)
                    clear()
                    show("history")
                  }}
                >
                  Restore from history
                </button>
              </div>
            ) : (
              <DashboardView
                key={ref(board)}
                board={board}
                session={session}
                catalog={catalog}
                inspect={admin ? inspect : undefined}
              />
            )}
            {dialog === "archive" && <ArchiveDialog boards={matches} {...props} />}
            {dialog === "share" && <ShareDialog key={ref(board)} board={board} {...props} />}
            {dialog === "history" && <HistoryDialog key={ref(board)} board={board} {...props} />}
          </>
        )}
      </div>
    )
  },
)
