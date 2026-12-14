import { useEffect, useState } from "react"
import { ArrowUp, ArrowUpRight, Check, Edit3, LayoutDashboard, Link2, Plus, X } from "lucide-react"
import type { Result, Tile } from "../core/studio"
import { Modal, Alert, ResourceState, errorText } from "./ui"
import {
  ChartType,
  Identifier,
  Output,
  ParameterValues,
  identifier,
  post,
  ref,
  useAction,
  type Board,
  type Saved,
  type StudioProps,
} from "./studio-ui"

export type BoardDraft = { board?: Board; tile?: Tile }
const tileFor = (q: Saved): Tile => ({ name: q.name, version: q.version, values: {}, chart: q.chart })

function DashboardTile({
  session,
  board,
  index,
  inspect,
}: Pick<StudioProps, "session"> & { board: Board; index: number; inspect?: () => void }) {
  const [result, setResult] = useState<Result>()
  const [error, setError] = useState("")
  const [attempt, retry] = useState(0)
  const tile = board.tiles[index]
  useEffect(() => {
    const controller = new AbortController()
    setError("")
    setResult(undefined)
    post<Result>(
      session,
      { op: "tile", dashboard: board.name, version: board.version, index },
      controller.signal,
    ).then(
      (data) => {
        if (!controller.signal.aborted) setResult(data)
      },
      (e) => {
        if (!controller.signal.aborted) setError(errorText(e))
      },
    )
    return () => controller.abort()
  }, [session, board, index, attempt])
  return (
    <section className="card stack pad studio-tile">
      <div className="between">
        <h3>{tile.title ?? tile.name}</h3>
        <div className="inline">
          <span className="badge mono" title={tile.name}>
            v{tile.version}
          </span>
          {inspect && (
            <button
              className="icon ghost"
              title="Inspect query"
              aria-label={"Inspect " + ref(tile)}
              onClick={inspect}
            >
              <ArrowUpRight />
            </button>
          )}
        </div>
      </div>
      {result ? (
        <Output result={result} mode={tile.chart} />
      ) : (
        <ResourceState error={error} retry={() => retry(attempt + 1)} />
      )}
    </section>
  )
}

export function Dashboards({
  session,
  catalog,
  admin,
  dashboard,
  select,
  edit,
  start,
  inspect,
}: StudioProps & {
  admin: boolean
  dashboard?: string
  select: (name: string) => void
  edit: (draft: BoardDraft) => void
  start: () => void
  inspect: (tile: Tile) => void
}) {
  const board = dashboard ? catalog.dashboards.find((d) => d.name === dashboard) : catalog.dashboards[0]
  const [copied, copy] = useState("")
  const [fallback, show] = useState("")
  const [tileFilter, filter] = useState("")
  const create = () => (catalog.queries.length ? edit({}) : start())
  const url = new URL(location.pathname, location.origin)
  url.searchParams.set("env", session.env)
  url.hash = "#studio/" + board?.name
  async function share() {
    try {
      await navigator.clipboard.writeText(url.href)
      copy(url.href)
    } catch {
      show(url.href)
    }
  }
  if (!catalog.dashboards.length)
    return (
      <div className="card empty">
        <div className="tile large">
          <LayoutDashboard />
        </div>
        <h2>No dashboards yet</h2>
        {admin ? (
          <>
            <p>
              {catalog.queries.length
                ? "Choose the queries your team should see together."
                : "Build an insight or save a SQL query to start your first dashboard."}
            </p>
            <button className="primary" onClick={create}>
              <Plus />
              {catalog.queries.length ? "New dashboard" : "Build an insight"}
            </button>
          </>
        ) : (
          <p>Dashboards will appear here once an admin shares them with your team.</p>
        )}
      </div>
    )
  return (
    <div className="stack">
      <div className="between studio-wrap">
        <select
          aria-label="Dashboard"
          className="studio-picker"
          value={board?.name ?? ""}
          onChange={(e) => {
            select(e.target.value)
            filter("")
          }}
        >
          {!board && (
            <option disabled value="">
              Choose a dashboard
            </option>
          )}
          {catalog.dashboards.map((d) => (
            <option key={d.name} value={d.name}>
              {d.title}
            </option>
          ))}
        </select>
        <div className="inline studio-wrap">
          {board && (
            <button title="Only signed-in team members can open this link" onClick={share}>
              {copied === url.href ? (
                <>
                  <Check />
                  Link copied
                </>
              ) : (
                <>
                  <Link2 />
                  Copy link
                </>
              )}
            </button>
          )}
          {admin && board && (
            <button onClick={() => edit({ board })}>
              <Edit3 />
              Edit
            </button>
          )}
          {admin && (
            <button className="primary" onClick={create}>
              <Plus />
              New dashboard
            </button>
          )}
        </div>
      </div>
      {fallback === url.href && (
        <label>
          Team link
          <input readOnly onFocus={(e) => e.target.select()} value={url.href} />
        </label>
      )}
      {!board ? (
        <Alert>This dashboard is unavailable in this environment.</Alert>
      ) : (
        <>
          <div className="between studio-wrap">
            <small>
              Revision {board.version} · {board.tiles.length}{" "}
              {board.tiles.length === 1 ? "report" : "reports"} · Updated{" "}
              {new Date(board.createdAt).toLocaleDateString()}
            </small>
            {board.tiles.length > 5 && (
              <input
                className="studio-filter"
                type="search"
                aria-label="Find a report"
                placeholder="Find a report…"
                value={tileFilter}
                onChange={(e) => filter(e.target.value)}
              />
            )}
          </div>
          <div className="studio-grid">
            {board.tiles.map((tile, i) =>
              board.tiles.length <= 5 ||
              (tile.title ?? tile.name).toLowerCase().includes(tileFilter.toLowerCase()) ? (
                <DashboardTile
                  key={ref(board) + "-" + i}
                  session={session}
                  board={board}
                  index={i}
                  inspect={admin ? () => inspect(tile) : undefined}
                />
              ) : null,
            )}
          </div>
        </>
      )}
    </div>
  )
}

export function DashboardEditor({
  session,
  catalog,
  draft,
  close,
  saved,
}: StudioProps & {
  draft: BoardDraft
  close: () => void
  saved: (name: string) => void
}) {
  const { tile } = draft
  const [board, setBoard] = useState(draft.board)
  const [title, setTitle] = useState(board?.title ?? "")
  const [name, setName] = useState(board?.name ?? "")
  const [tiles, setTiles] = useState<Tile[]>(board?.tiles ?? (tile ? [tile] : [tileFor(catalog.queries[0])]))
  const { busy, error, run } = useAction()
  const replace = (i: number, next: Tile) => setTiles(tiles.map((v, j) => (j === i ? next : v)))
  return (
    <Modal
      title={tile ? "Add to dashboard" : board ? "Edit dashboard" : "New dashboard"}
      wide
      close={() => !busy && close()}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          void run(async () => {
            await post(session, {
              op: "dashboard",
              expected: board?.version ?? 0,
              dashboard: {
                name,
                title,
                tiles: tiles.map(({ name, version, values, chart }) => ({ name, version, values, chart })),
              },
            })
            saved(name)
          })
        }}
      >
        <div className="stack modal-body">
          {tile && (
            <label>
              Destination
              <select
                value={board?.name ?? ""}
                onChange={(e) => {
                  const target = catalog.dashboards.find((d) => d.name === e.target.value)
                  setBoard(target)
                  setTitle(target?.title ?? "")
                  setName(target?.name ?? "")
                  setTiles([...(target?.tiles ?? []), tile])
                }}
              >
                <option value="">Create a dashboard</option>
                {catalog.dashboards.map((d) => (
                  <option key={d.name} value={d.name} disabled={d.tiles.length >= 24}>
                    {d.title}
                  </option>
                ))}
              </select>
            </label>
          )}
          <div className="columns">
            <label>
              Dashboard title
              <input
                value={title}
                required
                maxLength={100}
                onChange={(e) => {
                  if (!board && name === identifier(title)) setName(identifier(e.target.value))
                  setTitle(e.target.value)
                }}
              />
            </label>
            <Identifier label="Dashboard key" value={name} change={setName} locked={!!board} />
          </div>
          <p>
            Team members can see the results of each pinned query version. Parameter values stay with the
            dashboard.
          </p>
          {tiles.map((item, i) => {
            const query = catalog.queries.find((q) => ref(q) === ref(item))
            return (
              <div key={i} className="studio-edit-tile stack">
                <div className="between">
                  <h3>Report {i + 1}</h3>
                  <div className="inline">
                    {i > 0 && (
                      <button
                        type="button"
                        className="icon"
                        aria-label={"Move report " + (i + 1) + " up"}
                        onClick={() => {
                          const next = [...tiles]
                          next.splice(i - 1, 2, item, tiles[i - 1])
                          setTiles(next)
                        }}
                      >
                        <ArrowUp />
                      </button>
                    )}
                    <button
                      type="button"
                      className="icon"
                      disabled={tiles.length === 1}
                      aria-label={"Remove report " + (i + 1)}
                      onClick={() => setTiles(tiles.filter((_, j) => i !== j))}
                    >
                      <X />
                    </button>
                  </div>
                </div>
                <div className="studio-fields">
                  <label>
                    Saved query
                    <select
                      required
                      value={ref(item)}
                      onChange={(e) =>
                        replace(i, tileFor(catalog.queries.find((q) => ref(q) === e.target.value)!))
                      }
                    >
                      {catalog.queries.map((q) => (
                        <option key={ref(q)} value={ref(q)}>
                          {q.title} · {ref(q)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <ChartType value={item.chart} change={(chart) => replace(i, { ...item, chart })} />
                </div>
                {query && (
                  <ParameterValues
                    params={query.params}
                    values={item.values}
                    change={(values) => replace(i, { ...item, values })}
                  />
                )}
              </div>
            )
          })}
          <button
            type="button"
            className="start"
            disabled={tiles.length >= 24}
            onClick={() => setTiles([...tiles, tileFor(catalog.queries[0])])}
          >
            <Plus />
            Add report
          </button>
          {error && <Alert>{error}</Alert>}
        </div>
        <footer>
          <button type="button" disabled={busy} onClick={close}>
            Cancel
          </button>
          <button className="primary" disabled={busy}>
            Save dashboard
          </button>
        </footer>
      </form>
    </Modal>
  )
}
