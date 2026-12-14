import { useCallback, useEffect, useMemo, useState } from "react"
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Download,
  Filter,
  Maximize,
  Minimize,
  RefreshCw,
} from "lucide-react"
import type { Result, Tile } from "../core/studio"
import { Alert, Modal, ResourceState, errorText } from "./ui"
import { Output, post, ref, useAction, type Board, type StudioProps } from "./studio-ui"
import { ViewControls, type DashboardInput } from "./dashboard-controls"
import { download, groupTiles, isReport, reportCSV, runReports, tileTitle } from "./dashboard-layout"
import { DashboardNote } from "./dashboard-notes"

type Loader = (index: number, signal: AbortSignal, force?:boolean) => Promise<Result>
type Display = { result?: Result; error?: string }

function useReports(load: Loader, indices: number[], node: HTMLDivElement | null) {
  const [attempt, retry] = useState(0)
  const refreshes = useMemo(()=>new Set<number>(),[load])
  const cache = useMemo(() => new Map<number, Display>(), [load])
  const [, redraw] = useState(0)
  const key = JSON.stringify(indices)
  useEffect(() => {
    if (!node) return
    const controller = new AbortController()
    const elements = new Map(
      Array.from(node.querySelectorAll<HTMLElement>("[data-report]"), (el) => [
        Number(el.dataset.report),
        el,
      ]),
    )
    const visible = (index: number) => {
      const bounds = elements.get(index)?.getBoundingClientRect()
      return !!bounds && bounds.top < window.innerHeight && bounds.bottom >= 0
    }
    const execute = async (index: number) => {
      let next: Display
      try {
        next = { result: await load(index, controller.signal, refreshes.has(index)) }
      } catch (error) {
        next = { error: errorText(error) }
      }
      if (!controller.signal.aborted) {
        refreshes.delete(index)
        cache.set(index, next)
        redraw((v) => v + 1)
      }
    }
    const indices: number[] = JSON.parse(key)
    void runReports(
      indices.filter((index) => !cache.has(index)),
      visible,
      execute,
      controller.signal,
    )
    return () => controller.abort()
  }, [load, key, node, cache, attempt,refreshes])
  return {
    cache,
    retry: (index: number) => {
      refreshes.add(index)
      cache.delete(index)
      retry((v) => v + 1)
    },
  }
}

function csv(filename: string, text: string) {
  download(filename + ".csv", new Blob([text], { type: "text/csv;charset=utf-8" }))
}

type GridProps = {
  board: Board
  load: Loader
  inspect?: (tile: Tile) => void
  drill?: (index: number) => ((label: string, series?: string) => void) | undefined
  controls?: boolean
}

export function BoardGrid({ board, load, inspect, drill, controls = false }: GridProps) {
  const [search, find] = useState("")
  const [tab, select] = useState("")
  const [collapsed, setCollapsed] = useState(
    () => new Set(board.groups?.filter((g) => g.collapsed).map((g) => g.id)),
  )
  const [node, setNode] = useState<HTMLDivElement | null>(null)
  const { busy, error, run } = useAction()
  const groups = groupTiles(board, search)
  const tabs = board.view === "tabs"
  const active = groups.find((group) => group.id === tab) ?? groups[0]
  const displayed = tabs && active ? [active] : groups
  const open = (id: string) => tabs || !!search || !collapsed.has(id)
  const reports = displayed
    .flatMap((group) => (open(group.id) ? group.indices : []))
    .filter((index) => isReport(board.tiles[index]))
  const { cache, retry } = useReports(load, reports, node)
  const pending = reports.some((i) => !cache.has(i))
  const failed = reports.some((i) => cache.get(i)?.error)
  const png = () =>
    run(async () => {
      if (!node) return
      const { toBlob } = await import("html-to-image")
      const image = await toBlob(node, {
        backgroundColor: "#fbfaf5",
        pixelRatio: 1.5,
        preferredFontFormat: "woff2",
        filter: (el) => !el.classList?.contains("dashboard-actions"),
        fetchRequestInit: { credentials: "omit", referrerPolicy: "no-referrer" },
        includeQueryParams: true,
      })
      if (!image) throw Error("Could not create an image. Try narrowing the view.")
      download(board.name + ".png", image)
    })
  function tile(index: number, single: boolean) {
    const item = board.tiles[index]
    const { result, error } = cache.get(index) ?? {}
    const query = isReport(item) && item.kind !== "experiments"
    return (
      <section
        className="card stack pad studio-tile"
        data-report={index}
        key={item.id ?? index}
        style={{
          gridColumn: "span " + (item.width ?? (single ? 12 : 6)),
          minHeight: item.height ? item.height * 64 : undefined,
        }}
      >
        {(isReport(item) || item.title) && (
          <div className="between studio-wrap">
            <h3>{tileTitle(item)}</h3>
            <div className="inline studio-wrap dashboard-actions">
              {query && controls && (
                <span className="badge mono" title={item.name}>
                  {item.environment && item.environment + " · "}v{item.version}
                </span>
              )}
              {controls && result && (
                <button type="button" className="icon ghost" title="Refresh report" aria-label={"Refresh "+tileTitle(item)} onClick={()=>retry(index)}><RefreshCw/></button>
              )}
              {controls && result && (
                <button
                  type="button"
                  className="icon ghost"
                  title="Download CSV"
                  aria-label={"Download " + tileTitle(item) + " CSV"}
                  onClick={() => csv(board.name + "-" + (index + 1), reportCSV(result))}
                >
                  <Download />
                </button>
              )}
              {query && inspect && !item.environment && (
                <button
                  className="icon ghost"
                  title="Inspect query"
                  aria-label={"Inspect " + ref(item)}
                  onClick={() => inspect(item)}
                >
                  <ArrowUpRight />
                </button>
              )}
            </div>
          </div>
        )}
        {item.kind === "text" ? (
          <DashboardNote text={item.text || ""} />
        ) : item.kind === "image" ? (
          <img
            className="dashboard-image"
            src={item.url}
            alt={item.title || ""}
            loading="lazy"
            referrerPolicy="no-referrer"
          />
        ) : result ? (
          <>
            {!!result.ignored?.length && <small>Filters skipped · {result.ignored.join(", ")}</small>}
            <Output
              result={result}
              mode={item.chart}
              format={item.format}
              annotations={board.annotations}
              onDrill={query && item.chart !== "cumulative" && !item.environment ? drill?.(index) : undefined}
            />
          </>
        ) : (
          <ResourceState error={error} retry={() => retry(index)} />
        )}
      </section>
    )
  }
  return (
    <div className="stack">
      <div className="between studio-wrap">
        {board.tiles.length > 5 && (
          <input
            className="studio-filter"
            type="search"
            aria-label="Find a report"
            placeholder="Find a report…"
            value={search}
            onChange={(e) => find(e.target.value)}
          />
        )}
        {controls && (
          <div className="inline studio-wrap dashboard-actions">
            <small aria-live="polite">
              {pending
                ? reports.filter((i) => cache.has(i)).length + " of " + reports.length + " loaded"
                : failed
                  ? "Some reports failed"
                  : "Export this view"}
            </small>
            <button
              disabled={pending || failed || !reports.length}
              title="Download the open reports as CSV"
              onClick={() => {
                const sections = reports.map((i) => {
                  const heading = reportCSV({
                    ...cache.get(i)!.result!,
                    columns: [tileTitle(board.tiles[i])],
                    rows: [],
                  })
                  return heading + "\r\n" + reportCSV(cache.get(i)!.result!)
                })
                csv(board.name, sections.join("\r\n\r\n"))
              }}
            >
              CSV
            </button>
            <button
              disabled={busy || pending || !displayed.length}
              title="Save a snapshot of the current layout"
              onClick={png}
            >
              {busy ? "Preparing…" : "PNG"}
            </button>
            <button onClick={() => window.print()}>Print / PDF</button>
          </div>
        )}
      </div>
      {error && <Alert>{error}</Alert>}
      <div ref={setNode} className="stack dashboard-content">
        {!groups.length && <p>{board.tiles.length?"No matching reports.":"This dashboard has no tiles yet."}</p>}
        {tabs && groups.length > 1 && (
          <div className="tabs">
            {groups.map((group) => (
              <button key={group.id} aria-pressed={group === active} onClick={() => select(group.id)}>
                {group.title}
              </button>
            ))}
          </div>
        )}
        {displayed.map((group) => (
          <div key={group.id} className="stack dashboard-section">
            {!tabs && group.id && (
              <button
                className="start ghost"
                aria-expanded={open(group.id)}
                onClick={() => {
                  const next = new Set(collapsed)
                  if (next.has(group.id)) next.delete(group.id)
                  else next.add(group.id)
                  setCollapsed(next)
                }}
              >
                {open(group.id) ? <ChevronDown /> : <ChevronRight />}
                {group.title} · {group.indices.length}
              </button>
            )}
            {open(group.id) && (
              <div className="studio-grid dashboard-grid">
                {group.indices.map((i) => tile(i, group.indices.length === 1))}
              </div>
            )}
          </div>
        ))}
        {!!board.annotations?.length && (
          <section className="card pad stack">
            <h3>Annotations</h3>
            {board.annotations
              .slice()
              .sort((a, b) => a.date.localeCompare(b.date))
              .map(({ date, text }, i) => (
                <div className="inline studio-wrap" key={i}>
                  <time className="badge mono" dateTime={date}>
                    {date}
                  </time>
                  {text}
                </div>
              ))}
          </section>
        )}
      </div>
    </div>
  )
}

function Drill({
  heading,
  load,
  close,
}: {
  heading: string
  load: (signal: AbortSignal) => Promise<Result>
  close: () => void
}) {
  const [state, setState] = useState<Display>({})
  const [attempt, retry] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setState({})
    load(controller.signal).then(
      (data) => {
        if (!controller.signal.aborted) setState({ result: data })
      },
      (error) => {
        if (!controller.signal.aborted) setState({ error: errorText(error) })
      },
    )
    return () => controller.abort()
  }, [load, attempt])
  return (
    <Modal title="People behind this point" label={heading} close={close} wide>
      <div className="modal-body stack">
        {state.result ? (
          <>
            <Output mode="table" result={state.result} />
            <button className="start" onClick={() => csv("people", reportCSV(state.result!))}>
              Download CSV
            </button>
          </>
        ) : (
          <ResourceState error={state.error} retry={() => retry((v) => v + 1)} />
        )}
      </div>
    </Modal>
  )
}

export function DashboardView({
  board,
  session,
  catalog,
  inspect,
}: Pick<StudioProps, "session" | "catalog"> & {
  board: Board
  inspect?: (tile: Tile) => void
}) {
  const [input, apply] = useState<DashboardInput>({})
  const [expanded, expand] = useState(!!board.variables?.length)
  const [attempt, refresh] = useState(0)
  const [interval, every] = useState(0)
  const [full, maximize] = useState(false)
  const [point, setPoint] = useState<{ heading: string; load: (signal: AbortSignal) => Promise<Result> }>()
  const load = useCallback<Loader>(
    (index, signal,force) =>
      post<Result>(
        session,
        {
          op: "tile",
          dashboard: board.name,
          version: board.version,
          index,
          ...input,
          refresh: catalog.admin && (attempt > 0 || !!force),
        },
        signal,
      ),
    [session, board, catalog.admin, input, attempt],
  )
  useEffect(() => {
    if (!interval) return
    const id = setInterval(() => {
      if (!document.hidden) refresh((v) => v + 1)
    }, interval * 60000)
    return () => clearInterval(id)
  }, [interval])
  useEffect(() => {
    if (!full) return
    const exit = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !document.querySelector("dialog[open]")) maximize(false)
    }
    window.addEventListener("keydown", exit)
    return () => window.removeEventListener("keydown", exit)
  }, [full])
  return (
    <div className="stack dashboard-view" data-expanded={full}>
      <div className="between studio-wrap">
        <div className="stack dashboard-description">
          <h2>{board.title}</h2>
          {board.description && <p>{board.description}</p>}
          <small>
            Revision {board.version} · {board.tiles.length} {board.tiles.length === 1 ? "tile" : "tiles"} ·
            Updated {new Date(board.createdAt).toLocaleDateString()}
          </small>
          {board.tags?.length || board.folder || board.template || board.pinned ? (
            <div className="inline studio-wrap">
              {board.pinned && <span className="badge">Pinned</span>}
              {board.template && <span className="badge">Template</span>}
              {board.folder && <span className="badge">{board.folder}</span>}
              {board.tags?.map((tag) => (
                <span key={tag} className="badge">
                  {tag}
                </span>
              ))}
            </div>
          ) : null}
        </div>
        <div className="inline studio-wrap dashboard-actions">
          <button aria-expanded={expanded} onClick={() => expand(!expanded)}>
            <Filter />
            {Object.keys(input).length ? "Filters applied" : "Filters"}
          </button>
          <button onClick={() => refresh((v) => v + 1)}>
            <RefreshCw />
            Refresh reports
          </button>
          <select
            className="dashboard-auto"
            value={interval}
            onChange={(e) => every(Number(e.target.value))}
            aria-label="Auto refresh"
          >
            <option value={0}>Manual</option>
            {[1, 5, 15, 30, 60].map((n) => (
              <option key={n} value={n}>
                Every {n} min
              </option>
            ))}
          </select>
          <button
            className="icon"
            title={full ? "Exit full screen" : "Full screen"}
            aria-label={full ? "Exit full screen" : "Full screen"}
            onClick={() => maximize(!full)}
          >
            {full ? <Minimize /> : <Maximize />}
          </button>
        </div>
      </div>
      <div hidden={!expanded} className="card pad dashboard-actions">
        <ViewControls
          admin={catalog.admin}
          variables={board.variables}
          cohorts={catalog.cohorts}
          apply={(next) => {
            apply(next)
            refresh(0)
          }}
        />
      </div>
      <BoardGrid
        board={board}
        load={load}
        inspect={inspect}
        controls
        drill={
          catalog.admin
            ? (index) => {
                const item = board.tiles[index]
                const insight = catalog.queries.find((q) => ref(q) === ref(item))?.insight
                if (!insight || insight.formula) return
                return (label, series) =>
                  setPoint({
                    heading: [tileTitle(item), label, series].filter(Boolean).join(" · "),
                    load: (signal) =>
                      post<Result>(
                        session,
                        {
                          op: "drill",
                          dashboard: board.name,
                          version: board.version,
                          index,
                          ...input,
                          label,
                          series,
                        },
                        signal,
                      ),
                  })
              }
            : undefined
        }
      />
      {point && <Drill {...point} close={() => setPoint(undefined)} />}
    </div>
  )
}
