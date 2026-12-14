import { Command, Component, Query, Subscription, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Option, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { StudioReviews } from "./studio-reviews"
import { ChartNoAxesCombined, Database, LayoutDashboard, RefreshCw, SquareTerminal } from "./icons"
import { Access, ConfigSchema, ConsoleApi, RequestError, Session } from "./api"
import { failureMessage } from "./effects"
import { Alert, Heading, ResourceState } from "./ui"
import { Dashboards, DashboardEditor } from "./studio-dashboards"
import { BoardDraftSchema } from "./dashboard-editor"
import { QueryEditor, Seed } from "./studio-query"
import { StudioCatalogSchema, TileSchema } from "./studio-ui"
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
const Tab = Schema.Literals(tabs.map(([name]) => name))
const StudioMessage = UiSchema.TaggedEnum({
  SelectedTab: { tab: Tab },
  RequestedReload: {},
  SelectedDashboard: { name: Schema.String },
  RequestedEditDashboard: { draft: BoardDraftSchema },
  RequestedStartInsight: {},
  RequestedInspectTile: { tile: TileSchema },
  RequestedAddTile: { tile: TileSchema },
  RequestedCloseEditor: {},
  SavedDashboard: { name: Schema.String },
  CreatedAudience: { notice: Schema.String },
  ChangedWarehouse: { notice: Schema.String },
  PublishedQuery: { notice: Schema.String },
  PublishedMetric: { notice: Schema.String },
  RequestedExplore: { table: Schema.String, engine: Schema.Literals(["iceberg", "local"]) },
  RequestedInspectMetric: { name: Schema.String, version: Schema.Number },
  RequestedConfig: { config: ConfigSchema, notice: Schema.String },
  ExpiredNotice: {},
})
const StudioEvents = UiSchema.TaggedEnum({ RequestedConfig: { config: ConfigSchema } })
const StudioModel = Schema.Struct({
  tab: Tab,
  dashboard: Schema.UndefinedOr(Schema.String),
  board: Schema.UndefinedOr(BoardDraftSchema),
  seed: Schema.UndefinedOr(Schema.Struct({ id: Schema.Number, value: Seed })),
  notice: Schema.String,
  error: Schema.String,
})
class GetCatalog extends Query.Service<GetCatalog>()("studio/GetCatalog", {
  args: { session: Session },
  success: StudioCatalogSchema,
  error: RequestError,
  staleTime: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { read } = yield* ConsoleApi
      return ({ session }) => read(StudioCatalogSchema)(session, "studio")
    }),
  )
}
const RefreshCatalog = Command.make("studio/RefreshCatalog", { args: { session: Session } }, (args) =>
  GetCatalog.invalidate(args).pipe(Effect.as(Component.noop)),
)

// Keep the editor mounted through transient failures, but never display
// cached administrative data after access has been denied.
const availableCatalog = (result: AsyncResult.AsyncResult<typeof StudioCatalogSchema.Type, RequestError>) => {
  const status = Option.getOrUndefined(AsyncResult.error(result))?.status
  return status === 401 || status === 403 ? undefined : Option.getOrUndefined(AsyncResult.value(result))
}
const StudioDef = Html.component({
  name: "Studio",
  props: Schema.Struct({
    session: Session,
    access: Access,
    draft: ConfigSchema,
    dashboard: Schema.optional(Schema.String),
  }),
  model: StudioModel,
  message: StudioMessage,
  events: StudioEvents,
  queries: {
    catalog: {
      query: GetCatalog,
      args: ({ props }) => ({ session: props.session }),
    },
  },
})
const inspect = (name: string, version: number, values = {}) =>
  StudioDef.update(($) => {
    const query = availableCatalog($.queries.catalog)?.queries.find(
      (q) => q.name === name && q.version === version,
    )
    if (!query) return $.evolve({ error: "Query unavailable. Refresh the dashboard and try again." })
    return $.evolve({
      seed: { id: ($.model.seed?.id ?? 0) + 1, value: { query, values } },
      tab: query.insight ? "Insights" : "Queries",
      error: "",
    })
  })
const reload = StudioDef.update(($) =>
  $.evolve({ error: "" }).run(RefreshCatalog.make({ session: $.props.session })),
)
const announce = (notice: string) => StudioDef.update(($) => $.combine(reload).evolve({ notice }))
export const Studio = StudioDef.make({
  init: ({ props }) => ({
    tab: "Dashboards",
    dashboard: props.dashboard,
    notice: "",
    error: "",
    seed: undefined,
    board: undefined,
  }),
  subscriptions: ({ model }) => [
    model.notice
      ? Subscription.make("notice", model.notice, () =>
          Stream.fromEffect(Effect.sleep("6 seconds").pipe(Effect.as(StudioMessage.ExpiredNotice()))),
        )
      : false,
  ],
  update: {
    SelectedTab: ($, { tab }) => $.evolve({ tab }),
    RequestedReload: reload,
    SelectedDashboard: ($, { name }) => $.evolve({ dashboard: name }),
    RequestedEditDashboard: ($, { draft }) => $.evolve({ board: draft }),
    RequestedStartInsight: ($) => $.evolve({ tab: "Insights" }),
    RequestedInspectTile: ($, { tile }) => $.combine(inspect(tile.name, tile.version, tile.values)),
    RequestedInspectMetric: ($, { name, version }) => $.combine(inspect(name, version)),
    RequestedAddTile: ($, { tile }) => $.evolve({ board: { tile } }),
    RequestedCloseEditor: ($) => $.evolve({ board: undefined }),
    SavedDashboard: ($, { name }) =>
      $.combine(announce("Saved the dashboard for your team.")).evolve({
        board: undefined,
        dashboard: name,
        tab: "Dashboards",
      }),
    ChangedWarehouse: ($, { notice }) => $.combine(announce(notice)),
    PublishedQuery: ($, { notice }) => $.combine(announce(notice)),
    PublishedMetric: ($, { notice }) => $.combine(announce(notice)),
    CreatedAudience: ($, { notice }) => $.evolve({ notice }),
    RequestedConfig: ($, { config, notice }) =>
      $.evolve({ notice }).emit(StudioEvents.RequestedConfig({ config })),
    RequestedExplore: ($, { table, engine }) =>
      $.evolve({ seed: { id: ($.model.seed?.id ?? 0) + 1, value: { table, engine } }, tab: "Queries" }),
    ExpiredNotice: ($) => $.evolve({ notice: "" }),
  },
  view: (h, { tab, dashboard, seed, board, notice, error }) => {
    const { draft, session, access } = h.props
    const result = h.queries.catalog
    const retry = StudioMessage.RequestedReload()
    const catalog = availableCatalog(result)
    if (!catalog)
      return ResourceState(h, {
        retry,
        error: AsyncResult.isFailure(result) ? failureMessage(result.cause) : undefined,
      })
    const admin = catalog.admin && (access.actor.role === "admin" || access.actor.role === "owner")
    const props = { session, catalog }
    const seedTab = seed && "query" in seed.value && seed.value.query.insight ? "Insights" : "Queries"
    return h.div.class("studio").children(
      Heading(h, {
        title: "Studio",
        subtitle: admin
          ? "Build reports from product events and warehouse tables."
          : "View dashboards shared with your team.",
        children: h.button.on("click", retry).children(RefreshCw(h), "Refresh"),
      }),
      AsyncResult.isFailure(result) &&
        Alert(h, {
          children: "Refresh failed. Showing the last available catalog. " + failureMessage(result.cause),
        }),
      error && Alert(h, { children: error }),
      admin &&
        h.div.class("tabs").children(
          tabs.map(([name, Icon]) =>
            h.button
              .on("click", StudioMessage.SelectedTab({ tab: name }))
              .attr("aria-pressed", tab === name ? "true" : "false")
              .key(name)
              .children(Icon(h), name),
          ),
        ),
      admin && tab === "Dashboards" && StudioReviews(h, { props: { session }, onEmit: () => retry }),
      notice && Alert(h, { success: true, children: notice }),
      (tab === "Dashboards" || !admin) &&
        Dashboards(h, {
          props: { ...props, admin, dashboard },
          onEmit: {
            RequestedReload: () => retry,
            SelectedDashboard: ({ name }) => StudioMessage.SelectedDashboard({ name }),
            RequestedEdit: ({ draft }) => StudioMessage.RequestedEditDashboard({ draft }),
            RequestedStart: () => StudioMessage.RequestedStartInsight(),
            RequestedInspect: ({ tile }) => StudioMessage.RequestedInspectTile({ tile }),
          },
        }),
      admin &&
        (["Insights", "Queries"] as const).map((name) =>
          h.div
            .attr("hidden", tab !== name ? "" : undefined)
            .key(name)
            .children(
              QueryEditor(h, {
                key: name,
                props: {
                  ...props,
                  draft,
                  visual: name === "Insights",
                  active: tab === name,
                  seed: name === seedTab ? seed : undefined,
                },
                onEmit: {
                  RequestedReload: () => retry,
                  RequestedTile: ({ tile }) => StudioMessage.RequestedAddTile({ tile }),
                  Published: ({ notice }) => StudioMessage.PublishedQuery({ notice }),
                  CreatedAudience: ({ notice }) => StudioMessage.CreatedAudience({ notice }),
                  RequestedConfig: ({ config, notice }) => StudioMessage.RequestedConfig({ config, notice }),
                },
              }),
            ),
        ),
      admin &&
        tab === "Metrics" &&
        Metrics(h, {
          props: { ...props, draft },
          onEmit: {
            RequestedConfig: ({ config, notice }) => StudioMessage.RequestedConfig({ config, notice }),
            Published: ({ notice }) => StudioMessage.PublishedMetric({ notice }),
            RequestedInspect: ({ name, version }) => StudioMessage.RequestedInspectMetric({ name, version }),
          },
        }),
      admin &&
        tab === "Warehouse" &&
        Warehouse(h, {
          props,
          onEmit: {
            RequestedExplore: ({ table, engine }) => StudioMessage.RequestedExplore({ table, engine }),
            ChangedWarehouse: ({ notice }) => StudioMessage.ChangedWarehouse({ notice }),
          },
        }),
      board &&
        (admin || board.board?.canEdit) &&
        DashboardEditor(h, {
          props: { ...props, draft: board, owner: access.actor.role === "owner" },
          onEmit: {
            RequestedClose: () => StudioMessage.RequestedCloseEditor(),
            Saved: ({ name }) => StudioMessage.SavedDashboard({ name }),
          },
        }),
    )
  },
}).pipe(Component.provide(GetCatalog.layer))
