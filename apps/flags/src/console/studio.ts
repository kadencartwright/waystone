import { group, handle } from "./view"
import { screen } from "./screen"
import { StudioReviews } from "./studio-reviews"
import { ChartNoAxesCombined, Database, LayoutDashboard, RefreshCw, SquareTerminal } from "./icons"
import type { Config } from "../core/types"
import type { StudioCatalog, Tile } from "../core/studio"
import { Effect } from "effect"
import { request, type Session, type Access } from "./api"
import { Alert, Heading, ResourceState } from "./ui"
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
        yield* request<StudioCatalog>(session, "studio").pipe(
          Effect.match({
            onSuccess: (data) => setCatalog(data),
            onFailure: (e) => setError(e.message),
          }),
        )
      }),
      [session, revision],
    )
    ui.effect(
      "dismiss-notice",
      notice ? Effect.sleep(6000).pipe(Effect.map(() => setNotice(""))) : Effect.void,
      [notice],
    )
    return (h) => {
      if (!catalog) return ResourceState(h, { error, retry: reload })
      const admin = catalog.admin && (access.actor.role === "admin" || access.actor.role === "owner")
      const props = { session, catalog, reload }
      const seedTab = seed && "query" in seed && seed.query.insight ? "Insights" : "Queries"
      function addTile(tile: Tile) {
        editBoard({ tile })
      }
      return h.div.class("studio").children(
        Heading(h, {
          title: "Studio",
          subtitle: admin
            ? "Build reports from product events and warehouse tables."
            : "View dashboards shared with your team.",
          children: h.button.on("click", handle(reload)).children(RefreshCw(h), "Refresh"),
        }),
        error && Alert(h, { children: error }),
        admin &&
          h.div.class("tabs").children(
            tabs.map(([name, Icon]) =>
              h.button
                .on(
                  "click",
                  handle(() => open(name)),
                )
                .attr("aria-pressed", tab === name ? "true" : "false")
                .key(name)
                .children(Icon(h), name),
            ),
          ),
        admin && tab === "Dashboards" && StudioReviews(h, { session, reload }),
        notice && Alert(h, { success: true, children: notice }),
        (tab === "Dashboards" || !admin) &&
          Dashboards(h, {
            ...props,
            admin,
            dashboard,
            select,
            edit: editBoard,
            start: () => open("Insights"),
            inspect: (tile) => {
              const query = catalog.queries.find((q) => q.name === tile.name && q.version === tile.version)
              if (!query) return setError("Query unavailable. Refresh the dashboard and try again.")
              setSeed({ query, values: tile.values })
              open(query.insight ? "Insights" : "Queries")
            },
          }),
        admin &&
          group(
            (["Insights", "Queries"] as const).map((name) =>
              h.div
                .attr("hidden", tab !== name ? "" : undefined)
                .key(name)
                .children(
                  QueryEditor(h, {
                    ...props,
                    visual: name === "Insights",
                    active: tab === name,
                    addTile,
                    draft,
                    update,
                    notify: setNotice,
                    seed: name === seedTab ? seed : undefined,
                  }),
                ),
            ),
            tab === "Metrics" &&
              Metrics(h, {
                ...props,
                draft,
                update,
                notify: setNotice,
                inspect: ({ name, version }) => {
                  const query = catalog.queries.find((q) => q.name === name && q.version === version)
                  if (query) {
                    setSeed({ query, values: {} })
                    open("Queries")
                  }
                },
              }),
            tab === "Warehouse" &&
              Warehouse(h, {
                ...props,
                notify: setNotice,
                explore: (table) => {
                  setSeed(table)
                  open("Queries")
                },
              }),
          ),
        board &&
          (admin || board.board?.canEdit) &&
          DashboardEditor(h, {
            ...props,
            draft: board,
            owner: access.actor.role === "owner",
            close: () => editBoard(undefined),
            saved: (name) => {
              reload()
              editBoard(undefined)
              select(name)
              open("Dashboards")
              setNotice("Saved the dashboard for your team.")
            },
          }),
      )
    }
  },
)
