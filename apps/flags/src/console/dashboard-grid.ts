import { Command, Component, Mount, Query, Subscription, UiSchema } from "@effect/ui"
import { Html, HtmlFiles, HtmlSubscription } from "@effect/ui/html"
import { Effect, Redacted, Schema, Stream } from "effect"
import { css, group, type UI } from "./view"
import { ConsoleApi, RequestError, Session } from "./api"
import { failureMessage } from "./effects"
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Download,
  Filter,
  Maximize,
  Minimize,
  RefreshCw,
} from "./icons"
import type { DashboardFilters, Result, Tile } from "../core/studio"
import { Alert, Modal, ResourceState } from "./ui"
import {
  Output,
  ref,
  BoardSchema,
  TileSchema,
  ResultSchema,
  StudioProps,
  StudioCatalogSchema,
  type Board,
} from "./studio-ui"
import { ViewControls, DashboardInput } from "./dashboard-controls"
import { groupTiles, isReport, reportCSV, reportLimit, requestedReports, tileTitle } from "./dashboard-layout"
import { DashboardNote } from "./dashboard-notes"

function appliedFilters(board: Board, tile: Tile, input?: DashboardFilters, ignored?: string[]) {
  const filters = { ...(tile.ignoreFilters ? {} : { ...board.filters, ...input }), ...tile.filters }
  const parts: string[] = []
  if (tile.ignoreFilters) parts.push("Dashboard filters off")
  if (filters.days && !ignored?.includes("days")) parts.push(filters.days + " days")
  if (filters.asOf !== undefined && !ignored?.includes("asOf"))
    parts.push("Through " + new Date(filters.asOf).toISOString().slice(0, 10))
  if (filters.interval && !ignored?.includes("interval"))
    parts.push(filters.interval === "week" ? "Weekly" : "Daily")
  if (filters.breakdown && !ignored?.includes("breakdown")) parts.push("By " + filters.breakdown)
  if (filters.cohort && !ignored?.includes("cohort")) parts.push(filters.cohort)
  if (!ignored?.includes("filters"))
    for (const f of filters.filters ?? []) parts.push(f.property + " = " + f.value)
  return parts.join(" · ")
}

const Index = { index: Schema.Number }
const Point = { ...Index, label: Schema.String, segment: Schema.NullOr(Schema.String) }
const Details = Schema.Struct({ ...Point, heading: Schema.String })
const ReportArgs = {
  session: Session,
  dashboard: Schema.String,
  version: Schema.Number,
  input: DashboardInput,
  index: Schema.Number,
  attempt: Schema.Number,
}
class GetReport extends Query.Service<GetReport>()("dashboards/GetReport", {
  args: { ...ReportArgs, revision: Schema.Number, refresh: Schema.Boolean },
  success: ResultSchema,
  error: RequestError,
  staleTime: 0,
  idleTimeToLive: 0,
}) {
  // The share password lives in the component's scoped Layer. Query keys and
  // the query cache carry only the non-secret session scope and report inputs.
  static layer(password?: Redacted.Redacted<string>) {
    return this.toLayer(
      Effect.gen(function* () {
        const { request, post } = yield* ConsoleApi
        const limit = yield* reportLimit
        return ({ session, dashboard, version, input, index, refresh }) =>
          limit.withPermits(1)(
            (password
              ? request<unknown>(session, "shared", { password: Redacted.value(password), index }, "POST")
              : post<unknown>(session, { op: "tile", dashboard, version, ...input, index, refresh })
            ).pipe(
              Effect.filterOrFail(
                Schema.is(ResultSchema),
                () => new RequestError({ message: "Invalid report response." }),
              ),
            ),
          )
      }),
    )
  }
}

const DownloadCSV = Command.make(
  "DownloadCSV",
  { args: { name: Schema.String, text: Schema.String } },
  ({ name, text }) =>
    HtmlFiles.download(new File([text], name + ".csv", { type: "text/csv;charset=utf-8" })).pipe(
      Effect.as(Component.noop),
    ),
)
const PrintReports = Command.make("PrintReports", {}, () =>
  Effect.sync(() => {
    window.print()
    return Component.noop
  }),
)
const SaveSnapshot = Mount.make(
  "SaveSnapshot",
  { args: { name: Schema.String } },
  (node: HTMLDivElement, { name }) =>
    Effect.gen(function* () {
      const { toBlob } = yield* Effect.promise(() => import("html-to-image"))
      const image = yield* Effect.promise((signal) =>
        toBlob(node, {
          backgroundColor: "#fbfaf5",
          pixelRatio: 1.5,
          preferredFontFormat: "woff2",
          filter: (el) => !el.classList?.contains("dashboard-actions"),
          fetchRequestInit: { signal, credentials: "omit", referrerPolicy: "no-referrer" },
          includeQueryParams: true,
        }),
      )
      if (!image) return false
      yield* HtmlFiles.download(new File([image], name + ".png", { type: "image/png" }))
      return true
    }).pipe(Effect.catchCause(() => Effect.succeed(false))),
)
const ObserveReport = Mount.make("ObserveReport", {}, (node: HTMLElement) =>
  Effect.callback<void>((resume) => {
    if (typeof IntersectionObserver === "undefined") return resume(Effect.void)
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          observer.disconnect()
          resume(Effect.void)
        }
      },
      { rootMargin: "320px 0px" },
    )
    observer.observe(node)
    return Effect.sync(() => observer.disconnect())
  }),
)

const BoardGridProps = Schema.Struct({
  session: Session,
  board: BoardSchema,
  catalog: Schema.optional(StudioCatalogSchema),
  credential: Schema.optional(Schema.Redacted(Schema.String, { disallowJsonEncode: true })),
  input: DashboardInput,
  revision: Schema.Number,
})
const BoardGridModel = Schema.Struct({
  search: Schema.String,
  tab: Schema.String,
  collapsed: Schema.Array(Schema.String),
  all: Schema.Boolean,
  arrived: Schema.Array(Schema.Number),
  attempts: Schema.Record(Schema.String, Schema.Number),
  busy: Schema.Boolean,
  error: Schema.String,
})
const BoardGridMessage = UiSchema.TaggedEnum({
  UpdatedSearch: { search: Schema.String },
  SelectedTab: { id: Schema.String },
  ToggledGroup: { id: Schema.String },
  CompletedObserveReport: Index,
  ClickedLoadAll: {},
  ClickedRefresh: Index,
  ClickedInspect: Index,
  RequestedReportPeople: Point,
  ClickedDownloadReport: Index,
  ClickedDownloadAll: {},
  ClickedPrint: {},
  ClickedImage: {},
  CompletedSaveSnapshot: { saved: Schema.Boolean },
})
const BoardGridEvents = UiSchema.TaggedEnum({
  RequestedInspect: { tile: TileSchema },
  RequestedPeople: Point,
})
function layout(board: Board, { search, tab, collapsed }: typeof BoardGridModel.Type) {
  const groups = groupTiles(board, search)
  const tabs = board.view === "tabs"
  const active = groups.find((group) => group.id === tab) ?? groups[0]
  const displayed = tabs && active ? [active] : groups
  const open = (id: string) => tabs || !!search || !collapsed.includes(id)
  const reports = displayed
    .flatMap((group) => (open(group.id) ? group.indices : []))
    .filter((i) => isReport(board.tiles[i]))
  return { groups, tabs, active, displayed, open, reports }
}
const BoardGridDef = Html.component({
  name: "BoardGrid",
  props: BoardGridProps,
  model: BoardGridModel,
  message: BoardGridMessage,
  events: BoardGridEvents,
  restore: false,
  queries: {
    reports: {
      queryMany: GetReport,
      args: ({ props, model }) => {
        const { board, session, input, revision, catalog } = props
        const { reports } = layout(board, model)
        return requestedReports(reports, model.arrived, model.all).map((index) => {
          const attempt = model.attempts[index] ?? 0
          return {
            session,
            dashboard: board.name,
            version: board.version,
            index,
            input,
            revision,
            attempt,
            refresh: !!catalog?.admin && (revision > 0 || attempt > 0),
          }
        })
      },
    },
  },
})
const BoardGridView = BoardGridDef.make({
  init: ({ props: { board } }) => ({
    search: "",
    tab: "",
    collapsed: board.groups?.filter((g) => g.collapsed).map((g) => g.id) ?? [],
    all: false,
    arrived: [],
    attempts: {},
    busy: false,
    error: "",
  }),
  update: {
    UpdatedSearch: ($, { search }) => $.evolve({ search }),
    SelectedTab: ($, { id }) => $.evolve({ tab: id }),
    ToggledGroup: ($, { id }) =>
      $.evolve({ collapsed: (list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]) }),
    CompletedObserveReport: ($, { index }) =>
      $.evolve({ arrived: (list) => (list.includes(index) ? list : [...list, index]) }),
    ClickedLoadAll: ($) => $.evolve({ all: true }),
    ClickedRefresh: ($, { index }) => $.evolve({ attempts: (a) => ({ ...a, [index]: (a[index] ?? 0) + 1 }) }),
    ClickedInspect: ($, { index }) =>
      $.emit(BoardGridEvents.RequestedInspect({ tile: $.props.board.tiles[index] })),
    RequestedReportPeople: ($, { index, label, segment }) =>
      $.emit(BoardGridEvents.RequestedPeople({ index, label, segment })),
    ClickedDownloadReport: ($, { index }) => {
      const result = $.queries.reports.find((q) => q.args.index === index)?.result
      return result?._tag === "Success"
        ? $.run(
            DownloadCSV.make({ name: $.props.board.name + "-" + (index + 1), text: reportCSV(result.value) }),
          )
        : $.model
    },
    ClickedDownloadAll: ($) => {
      const { board } = $.props
      const { reports } = layout(board, $.model)
      const sections = []
      for (const index of reports) {
        const result = $.queries.reports.find((q) => q.args.index === index)?.result
        if (result?._tag !== "Success") return $.model
        const title = reportCSV({ ...result.value, columns: [tileTitle(board.tiles[index])], rows: [] })
        sections.push(title + "\r\n" + reportCSV(result.value))
      }
      return $.run(DownloadCSV.make({ name: board.name, text: sections.join("\r\n\r\n") }))
    },
    ClickedPrint: ($) => $.run(PrintReports.make()),
    ClickedImage: ($) => $.evolve({ busy: true, error: "" }),
    CompletedSaveSnapshot: ($, { saved }) =>
      $.evolve({ busy: false, error: saved ? "" : "Could not create an image. Try narrowing the view." }),
  },
  view: (h, model) => {
    const { board, catalog, input } = h.props
    const controls = !!catalog
    const inspect = !!catalog?.admin
    const { filters } = input
    const { search, busy, error } = model
    const { groups, tabs, active, displayed, open, reports } = layout(board, model)
    const deferred = reports.length > 12 && !model.all
    const results = new Map(h.queries.reports.map(({ args, result }) => [args.index, result]))
    const loaded = h.queries.reports.filter(({ result }) => result._tag !== "Initial").length
    const pending = loaded < reports.length
    const failed = h.queries.reports.some(({ result }) => result._tag === "Failure")
    const content = busy
      ? h.div.onMount(
          SaveSnapshot({ name: board.name }).pipe(
            Mount.map((saved) => BoardGridMessage.CompletedSaveSnapshot({ saved })),
          ),
        )
      : h.div
    function ReportTile(h: UI<typeof BoardGridMessage.Type>, index: number, single: boolean) {
      const item = board.tiles[index]
      const state = results.get(index)
      const result = state?._tag === "Success" ? state.value : undefined
      const error = state?._tag === "Failure" ? failureMessage(state.cause) : undefined
      const insight = inspect && catalog.queries.find((q) => ref(q) === ref(item))?.insight
      const section =
        isReport(item) && !state && deferred
          ? h.section.onMount(
              ObserveReport().pipe(Mount.map(() => BoardGridMessage.CompletedObserveReport({ index }))),
            )
          : h.section
      const summary = controls && inspect ? appliedFilters(board, item, filters, result?.ignored) : ""
      const query = isReport(item) && item.kind !== "experiments"
      return section
        .class("card stack pad studio-tile")
        .attr("data-report", String(index))
        .prop(
          "style",
          css({
            gridColumn: "span " + (item.width ?? (single ? 12 : 6)),
            minHeight: item.height ? item.height * 64 + "px" : undefined,
          }),
        )
        .key(String(item.id ?? index))
        .children(
          (isReport(item) || item.title) &&
            h.div.class("between studio-wrap").children(
              h.h3(tileTitle(item)),
              h.div.class("inline studio-wrap dashboard-actions").children(
                query &&
                  controls &&
                  h.span
                    .class("badge mono")
                    .attr("title", item.name)
                    .children(item.environment && item.environment + " · ", "v", String(item.version)),
                controls &&
                  result &&
                  h.button
                    .attr("type", "button")
                    .class("icon ghost")
                    .attr("title", "Refresh report")
                    .attr("aria-label", "Refresh " + tileTitle(item))
                    .on("click", BoardGridMessage.ClickedRefresh({ index }))
                    .children(RefreshCw(h)),
                controls &&
                  result &&
                  h.button
                    .attr("type", "button")
                    .class("icon ghost")
                    .attr("title", "Download CSV")
                    .attr("aria-label", "Download " + tileTitle(item) + " CSV")
                    .on("click", BoardGridMessage.ClickedDownloadReport({ index }))
                    .children(Download(h)),
                query &&
                  inspect &&
                  !item.environment &&
                  h.button
                    .class("icon ghost")
                    .attr("title", "Inspect query")
                    .attr("aria-label", "Inspect " + ref(item))
                    .on("click", BoardGridMessage.ClickedInspect({ index }))
                    .children(ArrowUpRight(h)),
              ),
            ),
          item.kind === "text"
            ? DashboardNote(h, { text: item.text || "" })
            : item.kind === "image"
              ? h.img
                  .class("dashboard-image")
                  .attr("src", item.url)
                  .attr("alt", item.title || "")
                  .attr("loading", "lazy")
                  .attr("referrerpolicy", "no-referrer")
              : result
                ? group(
                    summary && h.small(summary),
                    !!result.ignored?.length && h.small("Filters skipped · ", result.ignored.join(", ")),
                    Output(h, {
                      key: String(item.id ?? index),
                      props: {
                        result,
                        mode: item.chart,
                        format: item.format,
                        annotations: board.annotations,
                        drill:
                          query &&
                          item.chart !== "cumulative" &&
                          !item.environment &&
                          !!insight &&
                          !insight.formula,
                      },
                      onEmit: {
                        RequestedPeople: ({ label, segment }) =>
                          BoardGridMessage.RequestedReportPeople({ index, label, segment }),
                      },
                    }),
                  )
                : ResourceState(h, { error, retry: BoardGridMessage.ClickedRefresh({ index }) }),
        )
    }
    return h.div.class("stack").children(
      h.div.class("between studio-wrap").children(
        board.tiles.length > 5 &&
          h.input
            .class("studio-filter")
            .attr("type", "search")
            .attr("aria-label", "Find a report")
            .attr("placeholder", "Find a report…")
            .value(search)
            .on("input", (e) => BoardGridMessage.UpdatedSearch({ search: e.value })),
        controls &&
          h.div.class("inline studio-wrap dashboard-actions").children(
            h.small
              .attr("aria-live", "polite")
              .children(
                pending
                  ? loaded + " of " + reports.length + " loaded"
                  : failed
                    ? "Some reports failed"
                    : "Export this view",
              ),
            deferred &&
              pending &&
              h.button.on("click", BoardGridMessage.ClickedLoadAll()).children("Load all"),
            h.button
              .disabled(pending || failed || !reports.length)
              .attr("title", "Download the open reports as CSV")
              .on("click", BoardGridMessage.ClickedDownloadAll())
              .children("CSV"),
            h.button
              .disabled(busy || pending || !displayed.length)
              .attr("title", "Save a snapshot of the current layout")
              .on("click", BoardGridMessage.ClickedImage())
              .children(busy ? "Preparing…" : "PNG"),
            h.button.disabled(pending).on("click", BoardGridMessage.ClickedPrint()).children("Print / PDF"),
          ),
      ),
      error && Alert(h, { children: error }),
      content.class("stack dashboard-content").children(
        !groups.length &&
          h.p(board.tiles.length ? "No matching reports." : "This dashboard has no tiles yet."),
        tabs &&
          groups.length > 1 &&
          h.div.class("tabs").children(
            groups.map((group) =>
              h.button
                .attr("aria-pressed", group === active ? "true" : "false")
                .on("click", BoardGridMessage.SelectedTab({ id: group.id }))
                .key(group.id)
                .children(group.title),
            ),
          ),
        displayed.map((group) =>
          h.div
            .class("stack dashboard-section")
            .key(group.id)
            .children(
              !tabs &&
                group.id &&
                h.button
                  .class("start ghost")
                  .attr("aria-expanded", open(group.id) ? "true" : "false")
                  .on("click", BoardGridMessage.ToggledGroup({ id: group.id }))
                  .children(
                    open(group.id) ? ChevronDown(h) : ChevronRight(h),
                    group.title,
                    " · ",
                    String(group.indices.length),
                  ),
              open(group.id) &&
                h.div
                  .class("studio-grid dashboard-grid")
                  .children(group.indices.map((i) => ReportTile(h, i, group.indices.length === 1))),
            ),
        ),
        !!board.annotations?.length &&
          h.section.class("card pad stack").children(
            h.h3("Annotations"),
            board.annotations
              .slice()
              .sort((a, b) => a.date.localeCompare(b.date))
              .map(({ date, text }, i) =>
                h.div
                  .class("inline studio-wrap")
                  .key(String(i))
                  .children(h.time.class("badge mono").attr("datetime", date).children(date), text),
              ),
          ),
      ),
    )
  },
})
export const BoardGrid = Component.provide(BoardGridView, ({ credential }) => GetReport.layer(credential))

class GetPeople extends Query.Service<GetPeople>()("dashboards/GetPeople", {
  args: { ...ReportArgs, ...Point },
  success: ResultSchema,
  error: RequestError,
  staleTime: 0,
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { post } = yield* ConsoleApi
      return ({ session, dashboard, version, index, label, segment, input }) =>
        post<typeof ResultSchema.Type>(session, {
          op: "drill",
          dashboard,
          version,
          index,
          label,
          ...input,
          ...(segment === null ? {} : { series: segment }),
        })
    }),
  )
}
const DrillMessage = UiSchema.TaggedEnum({ ClickedClose: {}, ClickedRetry: {}, ClickedDownload: {} })
const DrillEvents = UiSchema.TaggedEnum({ RequestedClose: {} })
const Drill = Html.component({
  name: "Drill",
  props: Schema.Struct({ session: Session, board: BoardSchema, point: Details, input: DashboardInput }),
  model: Schema.Struct({ attempt: Schema.Number }),
  message: DrillMessage,
  events: DrillEvents,
  queries: {
    people: {
      query: GetPeople,
      args: ({ props: { session, point, board, input }, model }) => ({
        session,
        dashboard: board.name,
        version: board.version,
        input,
        index: point.index,
        label: point.label,
        segment: point.segment,
        attempt: model.attempt,
      }),
      dropPrevious: true,
    },
  },
})
  .make({
    init: () => ({ attempt: 0 }),
    update: {
      ClickedClose: ($) => $.emit(DrillEvents.RequestedClose()),
      ClickedRetry: ($) => $.evolve({ attempt: (n) => n + 1 }),
      ClickedDownload: ($) =>
        $.queries.people._tag === "Success"
          ? $.run(DownloadCSV.make({ name: "people", text: reportCSV($.queries.people.value) }))
          : $.model,
    },
    view: (h) => {
      const { people } = h.queries
      return Modal(h, {
        title: "People behind this point",
        label: h.props.point.heading,
        close: DrillMessage.ClickedClose(),
        wide: true,
        children: h.div.class("modal-body stack").children(
          people._tag === "Success"
            ? group(
                Output(h, { props: { mode: "table", result: people.value }, onEmit: () => undefined }),
                h.button.class("start").on("click", DrillMessage.ClickedDownload()).children("Download CSV"),
              )
            : ResourceState(h, {
                error: people._tag === "Failure" ? failureMessage(people.cause) : undefined,
                retry: DrillMessage.ClickedRetry(),
              }),
        ),
      })
    },
  })
  .pipe(Component.provide(GetPeople.layer))

const DashboardViewMessage = UiSchema.TaggedEnum({
  ClickedFilters: {},
  ClickedRefresh: {},
  SelectedInterval: { interval: Schema.Number },
  ClickedFullscreen: {},
  PressedEscape: {},
  ChangedVisibility: { visible: Schema.Boolean },
  ElapsedRefresh: {},
  AppliedControls: { input: DashboardInput },
  RequestedGridInspect: { tile: TileSchema },
  RequestedGridPeople: Point,
  RequestedCloseDrill: {},
})
const DashboardViewEvents = UiSchema.TaggedEnum({ RequestedInspect: { tile: TileSchema } })
export const DashboardView = Html.component({
  name: "DashboardView",
  props: Schema.Struct({ ...StudioProps, board: BoardSchema }),
  model: Schema.Struct({
    input: DashboardInput,
    expanded: Schema.Boolean,
    attempt: Schema.Number,
    interval: Schema.Number,
    full: Schema.Boolean,
    visible: Schema.Boolean,
    point: Schema.NullOr(Details),
  }),
  message: DashboardViewMessage,
  events: DashboardViewEvents,
}).make({
  init: ({ props }) => ({
    input: {},
    expanded: !!props.board.variables?.length,
    attempt: 0,
    interval: 0,
    full: false,
    visible: true,
    point: null,
  }),
  subscriptions: ({ model }) => [
    HtmlSubscription.onVisibility((visible) => DashboardViewMessage.ChangedVisibility({ visible })),
    model.interval > 0 &&
      model.visible &&
      Subscription.make("refresh", model.interval, () =>
        Stream.fromEffectRepeat(
          Effect.sleep(model.interval * 60000).pipe(Effect.as(DashboardViewMessage.ElapsedRefresh())),
        ),
      ),
    model.full &&
      !model.point &&
      HtmlSubscription.onDocument("keydown", (e) =>
        e.key === "Escape" && !e.defaultPrevented ? DashboardViewMessage.PressedEscape() : undefined,
      ),
  ],
  update: {
    ClickedFilters: ($) => $.evolve({ expanded: (open) => !open }),
    ClickedRefresh: ($) => $.evolve({ attempt: (n) => n + 1 }),
    SelectedInterval: ($, { interval }) => $.evolve({ interval }),
    ClickedFullscreen: ($) => $.evolve({ full: (full) => !full }),
    PressedEscape: ($) => $.evolve({ full: false }),
    ChangedVisibility: ($, { visible }) => $.evolve({ visible }),
    ElapsedRefresh: ($) => $.evolve({ attempt: (n) => n + 1 }),
    AppliedControls: ($, { input }) => $.evolve({ input, attempt: 0 }),
    RequestedGridInspect: ($, { tile }) => $.emit(DashboardViewEvents.RequestedInspect({ tile })),
    RequestedGridPeople: ($, { index, label, segment }) => {
      const { board, catalog } = $.props
      const item = board.tiles[index]
      const insight = catalog.queries.find((q) => ref(q) === ref(item))?.insight
      if (!catalog.admin || !insight || insight.formula) return $.model
      const heading = [
        tileTitle(item),
        insight.pathView === "journeys" ? JSON.parse(label).join(" → ") : label,
        segment,
      ]
        .filter(Boolean)
        .join(" · ")
      return $.evolve({ point: { heading, index, label, segment } })
    },
    RequestedCloseDrill: ($) => $.evolve({ point: null }),
  },
  view: (h, { expanded, full, interval, point, input, attempt }) => {
    const { board, catalog, session } = h.props
    return h.div
      .class("stack dashboard-view")
      .attr("data-expanded", String(full))
      .children(
        h.div.class("between studio-wrap").children(
          h.div.class("stack dashboard-description").children(
            h.h2(board.title),
            board.description && h.p(board.description),
            h.small(
              "Revision ",
              String(board.version),
              " · ",
              String(board.tiles.length),
              " ",
              board.tiles.length === 1 ? "tile" : "tiles",
              " · Updated ",
              new Date(board.createdAt).toLocaleDateString(),
            ),
            board.tags?.length || board.folder || board.template || board.pinned
              ? h.div.class("inline studio-wrap").children(
                  board.pinned && h.span.class("badge").children("Pinned"),
                  board.template && h.span.class("badge").children("Template"),
                  board.folder && h.span.class("badge").children(board.folder),
                  board.tags?.map((tag) => h.span.class("badge").key(tag).children(tag)),
                )
              : null,
          ),
          h.div.class("inline studio-wrap dashboard-actions").children(
            h.button
              .attr("aria-expanded", expanded ? "true" : "false")
              .on("click", DashboardViewMessage.ClickedFilters())
              .children(Filter(h), Object.keys(input).length ? "Filters applied" : "Filters"),
            h.button
              .on("click", DashboardViewMessage.ClickedRefresh())
              .children(RefreshCw(h), "Refresh reports"),
            h.select
              .class("dashboard-auto")
              .value(String(interval))
              .on("change", (e) => DashboardViewMessage.SelectedInterval({ interval: Number(e.value) }))
              .attr("aria-label", "Auto refresh")
              .children(
                h.option.attr("value", "0").children("Manual"),
                [1, 5, 15, 30, 60].map((n) =>
                  h.option.attr("value", String(n)).key(String(n)).children("Every ", String(n), " min"),
                ),
              ),
            h.button
              .class("icon")
              .attr("title", full ? "Exit full screen" : "Full screen")
              .attr("aria-label", full ? "Exit full screen" : "Full screen")
              .on("click", DashboardViewMessage.ClickedFullscreen())
              .children(full ? Minimize(h) : Maximize(h)),
          ),
        ),
        h.div
          .attr("hidden", !expanded ? "" : undefined)
          .class("card pad dashboard-actions")
          .children(
            ViewControls(h, {
              props: { admin: catalog.admin, variables: board.variables, cohorts: catalog.cohorts },
              onEmit: {
                Applied: ({ input }) => DashboardViewMessage.AppliedControls({ input }),
              },
            }),
          ),
        BoardGrid(h, {
          props: { session, board, catalog, input, revision: attempt },
          onEmit: {
            RequestedInspect: ({ tile }) => DashboardViewMessage.RequestedGridInspect({ tile }),
            RequestedPeople: ({ index, label, segment }) =>
              DashboardViewMessage.RequestedGridPeople({ index, label, segment }),
          },
        }),
        point &&
          Drill(h, {
            props: { session, board, point, input },
            onEmit: { RequestedClose: () => DashboardViewMessage.RequestedCloseDrill() },
          }),
      )
  },
})
