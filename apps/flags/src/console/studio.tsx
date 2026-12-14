import { screen } from "./screen"
import { StudioReviews } from "./studio-reviews"
import { ChartNoAxesCombined, Database, LayoutDashboard, RefreshCw, SquareTerminal } from "./icons"
import type { Config } from "../core/types"
import type { StudioCatalog, Tile } from "../core/studio"
import { Effect } from "effect"
import { requestEffect, type Session, type Access } from "./api"
import { Alert, Heading, ResourceState, errorText } from "./ui"
import { Dashboards, DashboardEditor, type BoardDraft } from "./studio-dashboards"
import { QueryEditor, type QuerySeed } from "./studio-query"
import { Warehouse } from "./studio-warehouse"
import { Metrics } from "./studio-metrics"
import "./studio.css"

const tabs = [
  ["Dashboards", LayoutDashboard],
  ["Insights", ChartNoAxesCombined],
  ["Queries", SquareTerminal],
  ["Metrics", ChartNoAxesCombined],
  ["Warehouse", Database],
] as const
type Tab = (typeof tabs)[number][0]

export const Studio = screen(
  "Studio",
  ({ session }: { session: Session; access: Access; draft: Config; update: (value: Config) => void }) => ({
    catalog: undefined as StudioCatalog | undefined,
    revision: 0,
    error: "",
    tab: "Dashboards" as Tab,
    dashboard:
      new URLSearchParams(location.search).get("env") === session.env
        ? location.hash.match(/^#studio\/([a-z][a-z0-9_]{0,47})$/)?.[1]
        : undefined,
    board: undefined as BoardDraft | undefined,
    seed: undefined as QuerySeed | undefined,
    notice: "",
  }),
  (ui, { session, access, draft, update }) => {
    const [catalog, setCatalog] = ui.bind("catalog")
    const [revision, refresh] = ui.bind("revision")
    const [error, setError] = ui.bind("error")
    const [tab, open] = ui.bind("tab")
    const [dashboard, select] = ui.bind("dashboard")
    const [board, editBoard] = ui.bind("board")
    const [seed, setSeed] = ui.bind("seed")
    const [notice, setNotice] = ui.bind("notice")
    const reload = () => refresh((value) => value + 1)
    ui.effect(
      "catalog",
      Effect.gen(function* () {
        setError("")
        yield* requestEffect<StudioCatalog>(session, "studio").pipe(
          Effect.match({
            onSuccess: (data) => setCatalog(data),
            onFailure: (e) => setError(errorText(e)),
          }),
        )
      }),
      [session, revision],
    )
    ui.observe(
      "dismiss-notice",
      () => {
        if (!notice) return
        const timeout = setTimeout(() => setNotice(""), 6000)
        return () => clearTimeout(timeout)
      },
      [notice],
    )
    if (!catalog) return <ResourceState error={error} retry={reload} />
    const admin = catalog.admin && (access.actor.role === "admin" || access.actor.role === "owner")
    const props = { session, catalog, reload }
    const seedTab = seed && "query" in seed && seed.query.insight ? "Insights" : "Queries"
    function addTile(tile: Tile) {
      editBoard({ tile })
    }
    return (
      <div className="studio">
        <Heading
          title="Studio"
          subtitle={
            admin
              ? "Build reports from product events and warehouse tables."
              : "View dashboards shared with your team."
          }
        >
          <button onClick={reload}>
            <RefreshCw />
            Refresh
          </button>
        </Heading>
        {error && <Alert>{error}</Alert>}
        {admin && (
          <div className="tabs">
            {tabs.map(([name, Icon]) => (
              <button key={name} onClick={() => open(name)} aria-pressed={tab === name}>
                <Icon />
                {name}
              </button>
            ))}
          </div>
        )}
        {admin && tab === "Dashboards" && <StudioReviews session={session} reload={reload} />}
        {notice && <Alert success>{notice}</Alert>}
        {(tab === "Dashboards" || !admin) && (
          <Dashboards
            {...props}
            admin={admin}
            dashboard={dashboard}
            select={select}
            edit={editBoard}
            start={() => open("Insights")}
            inspect={(tile) => {
              const query = catalog.queries.find((q) => q.name === tile.name && q.version === tile.version)
              if (!query) return setError("Query unavailable. Refresh the dashboard and try again.")
              setSeed({ query, values: tile.values })
              open(query.insight ? "Insights" : "Queries")
            }}
          />
        )}
        {admin && (
          <>
            {(["Insights", "Queries"] as const).map((name) => (
              <div key={name} hidden={tab !== name}>
                <QueryEditor
                  {...props}
                  visual={name === "Insights"}
                  active={tab === name}
                  addTile={addTile}
                  draft={draft}
                  update={update}
                  notify={setNotice}
                  seed={name === seedTab ? seed : undefined}
                />
              </div>
            ))}
            {tab === "Metrics" && (
              <Metrics
                {...props}
                draft={draft}
                update={update}
                notify={setNotice}
                inspect={({ name, version }) => {
                  const query = catalog.queries.find((q) => q.name === name && q.version === version)
                  if (query) {
                    setSeed({ query, values: {} })
                    open("Queries")
                  }
                }}
              />
            )}
            {tab === "Warehouse" && (
              <Warehouse
                {...props}
                notify={setNotice}
                explore={(table) => {
                  setSeed(table)
                  open("Queries")
                }}
              />
            )}
          </>
        )}
        {board && (admin || board.board?.canEdit) && (
          <DashboardEditor
            {...props}
            draft={board}
            owner={access.actor.role === "owner"}
            close={() => editBoard(undefined)}
            saved={(name) => {
              reload()
              editBoard(undefined)
              select(name)
              open("Dashboards")
              setNotice("Saved the dashboard for your team.")
            }}
          />
        )}
      </div>
    )
  },
)
