import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { ConsoleApi, Session } from "./api"
import { failureMessage } from "./effects"
import { group } from "./view"
import { Archive, Copy, Edit3, History, LayoutDashboard, Pin, PinOff, Plus, Search, Share2 } from "./icons"

import { Alert } from "./ui"
import { ref, BoardSchema, TileSchema, StudioProps } from "./studio-ui"
import { definition, BoardDraftSchema } from "./dashboard-editor"
import { DashboardView } from "./dashboard-grid"
import { DashboardDelivery } from "./dashboard-delivery"
import { ArchiveDialog, HistoryDialog, ShareDialog } from "./dashboard-sharing"
import "./dashboard-layout.css"

export { DashboardEditor, type BoardDraft } from "./dashboard-editor"
export { BoardGrid } from "./dashboard-grid"

const Collection = Schema.Literals(["active", "archive", "template"])
const DashboardsMessage = UiSchema.TaggedEnum({
  UpdatedSearch: { search: Schema.String },
  SelectedFolder: { folder: Schema.String },
  SelectedCollection: { scope: Collection },
  SelectedDashboard: { name: Schema.String },
  ClickedNew: {},
  ClickedBuildInsight: {},
  ClickedEdit: { board: BoardSchema },
  ClickedDuplicate: { board: BoardSchema },
  ClickedShare: {},
  ClickedHistory: {},
  ClickedArchive: {},
  ClickedRestore: { name: Schema.String },
  RequestedCloseDialog: {},
  RequestedReloadDialog: {},
  RequestedInspectTile: { tile: TileSchema },
  ClickedPin: { board: BoardSchema },
  CancelledPin: {},
  SucceededPinDashboard: { name: Schema.String },
  FailedPinDashboard: { error: Schema.String },
})
const DashboardsEvents = UiSchema.TaggedEnum({
  RequestedReload: {},
  SelectedDashboard: { name: Schema.String },
  RequestedEdit: { draft: BoardDraftSchema },
  RequestedStart: {},
  RequestedInspect: { tile: TileSchema },
})
class PinDashboard extends Command.Service<PinDashboard>()("dashboards/PinDashboard", {
  args: { session: Session, board: BoardSchema },
  success: DashboardsMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { post } = yield* ConsoleApi
      return ({ session, board }) =>
        Effect.gen(function* () {
          if (
            board.shared &&
            !confirm("Pinning changes this dashboard and revokes its external link. Continue?")
          )
            return DashboardsMessage.CancelledPin()
          yield* post(session, {
            op: "dashboard",
            dashboard: { ...definition(board), pinned: !board.pinned },
            expected: board.version,
          })
          return DashboardsMessage.SucceededPinDashboard({ name: board.name })
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.succeed(DashboardsMessage.FailedPinDashboard({ error: failureMessage(cause) })),
          ),
        )
    }),
  )
}

const clear = { scope: "active", search: "", folder: "" } as const
const dialogEvents = {
  RequestedClose: () => DashboardsMessage.RequestedCloseDialog(),
  RequestedReload: () => DashboardsMessage.RequestedReloadDialog(),
}
export const Dashboards = Html.component({
  name: "Dashboards",
  props: Schema.Struct({ ...StudioProps, admin: Schema.Boolean, dashboard: Schema.optional(Schema.String) }),
  model: Schema.Struct({
    search: Schema.String,
    folder: Schema.String,
    scope: Collection,
    dialog: Schema.NullOr(Schema.Literals(["share", "history", "archive"])),
    busy: Schema.Boolean,
    error: Schema.String,
  }),
  message: DashboardsMessage,
  events: DashboardsEvents,
})
  .make({
    init: () => ({ ...clear, dialog: null, busy: false, error: "" }),
    update: {
      UpdatedSearch: ($, { search }) => $.evolve({ search }),
      SelectedFolder: ($, { folder }) => $.evolve({ folder }),
      SelectedCollection: ($, { scope }) => $.evolve({ scope }),
      SelectedDashboard: ($, { name }) => $.emit(DashboardsEvents.SelectedDashboard({ name })),
      ClickedNew: ($) => $.evolve(clear).emit(DashboardsEvents.RequestedEdit({ draft: {} })),
      ClickedBuildInsight: ($) => $.emit(DashboardsEvents.RequestedStart()),
      ClickedEdit: ($, { board }) => $.emit(DashboardsEvents.RequestedEdit({ draft: { board } })),
      ClickedDuplicate: ($, { board }) =>
        $.evolve(clear).emit(DashboardsEvents.RequestedEdit({ draft: { copy: board } })),
      ClickedShare: ($) => $.evolve({ dialog: "share" }),
      ClickedHistory: ($) => $.evolve({ dialog: "history" }),
      ClickedArchive: ($) => $.evolve({ dialog: "archive" }),
      ClickedRestore: ($, { name }) =>
        $.evolve({ ...clear, dialog: "history" }).emit(DashboardsEvents.SelectedDashboard({ name })),
      RequestedCloseDialog: ($) => $.evolve({ dialog: null }),
      RequestedReloadDialog: ($) => $.emit(DashboardsEvents.RequestedReload()),
      RequestedInspectTile: ($, { tile }) => $.emit(DashboardsEvents.RequestedInspect({ tile })),
      ClickedPin: ($, { board }) =>
        $.model.busy
          ? $.model
          : $.evolve({ busy: true, error: "" }).run(PinDashboard.make({ session: $.props.session, board })),
      CancelledPin: ($) => $.evolve({ busy: false }),
      SucceededPinDashboard: ($, { name }) =>
        $.evolve({ busy: false })
          .emit(DashboardsEvents.SelectedDashboard({ name }))
          .emit(DashboardsEvents.RequestedReload()),
      FailedPinDashboard: ($, { error }) => $.evolve({ busy: false, error }),
    },
    view: (h, { search, folder, scope, dialog, busy, error }) => {
      const { session, catalog, admin, dashboard } = h.props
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
        folder || search || scope !== "active"
          ? (matches.find((d) => d === selected) ?? matches[0])
          : selected
      const folders = [...new Set(all.flatMap((d) => (d.folder ? [d.folder] : [])))].sort()
      if (!all.length)
        return h.div
          .class("card empty")
          .children(
            h.div.class("tile large").children(LayoutDashboard(h)),
            h.h2("No dashboards yet"),
            admin
              ? [
                  h.p("Collect reports, experiment results and notes in a shared workspace."),
                  h.div
                    .class("inline studio-wrap")
                    .children(
                      !catalog.queries.length &&
                        h.button
                          .on("click", DashboardsMessage.ClickedBuildInsight())
                          .children("Build an insight"),
                      h.button
                        .class("primary")
                        .on("click", DashboardsMessage.ClickedNew())
                        .children(Plus(h), "New dashboard"),
                    ),
                ]
              : h.p("Dashboards will appear here once an admin shares them with your team."),
          )

      return h.div.class("stack").children(
        h.div.class("between studio-wrap dashboard-toolbar").children(
          h.select
            .attr("aria-label", "Dashboard")
            .class("studio-picker")
            .value(board?.name ?? "")
            .on("change", (e) => DashboardsMessage.SelectedDashboard({ name: e.value }))
            .children(
              !board &&
                h.option
                  .disabled(true)
                  .attr("value", "")
                  .children(matches.length ? "Choose a dashboard" : "No matches"),
              board?.archived &&
                !matches.includes(board) &&
                h.option.attr("value", board.name).children(board.title, " · Archived"),
              matches.map((d) =>
                h.option
                  .attr("value", d.name)
                  .key(d.name)
                  .children(d.pinned ? "★ " : "", d.title),
              ),
            ),
          h.div
            .class("inline studio-wrap")
            .children(
              board &&
                !board.archived && [
                  h.button.on("click", DashboardsMessage.ClickedShare()).children(Share2(h), "Share"),
                  admin &&
                    !board.tiles.some((item) => item.environment) &&
                    DashboardDelivery(h, { key: ref(board), props: { session, board } }),
                  (admin || board.canEdit) &&
                    h.button.on("click", DashboardsMessage.ClickedEdit({ board })).children(Edit3(h), "Edit"),
                ],
              admin &&
                h.button
                  .class("primary")
                  .on("click", DashboardsMessage.ClickedNew())
                  .children(Plus(h), "New dashboard"),
            ),
        ),
        h.div.class("between studio-wrap dashboard-toolbar").children(
          h.div.class("inline studio-wrap dashboard-browse").children(
            h.label.class("input-icon").children(
              Search(h),
              h.input
                .attr("type", "search")
                .attr("aria-label", "Search dashboards")
                .attr("placeholder", "Search dashboards, tags…")
                .value(search)
                .on("input", (e) => DashboardsMessage.UpdatedSearch({ search: e.value })),
            ),
            !!folders.length &&
              h.select
                .attr("aria-label", "Folder")
                .value(folder)
                .on("change", (e) => DashboardsMessage.SelectedFolder({ folder: e.value }))
                .children(
                  h.option.attr("value", "").children("All folders"),
                  folders.map((f) => h.option.key(f).children(f)),
                ),
            h.select
              .value(scope)
              .attr("aria-label", "Dashboard collection")
              .on("change", (e) => DashboardsMessage.SelectedCollection({ scope: e.value as typeof scope }))
              .children(
                h.option.attr("value", "active").children("All dashboards"),
                h.option.attr("value", "template").children("Templates"),
                admin && h.option.attr("value", "archive").children("Archive"),
              ),
          ),
          admin &&
            board &&
            h.div.class("inline studio-wrap").children(
              !board.archived &&
                group(
                  h.button
                    .class("ghost")
                    .attr("title", board.pinned ? "Unpin dashboard" : "Pin dashboard")
                    .disabled(busy)
                    .on("click", DashboardsMessage.ClickedPin({ board }))
                    .children(board.pinned ? [PinOff(h), "Unpin"] : [Pin(h), "Pin"]),
                  h.button
                    .class("ghost")
                    .on("click", DashboardsMessage.ClickedDuplicate({ board }))
                    .children(Copy(h), board.template ? "Use template" : "Duplicate"),
                ),
              scope !== "archive" &&
                matches.length > 1 &&
                h.button
                  .class("ghost")
                  .on("click", DashboardsMessage.ClickedArchive())
                  .children(Archive(h), "Bulk archive"),
              h.button
                .class("ghost")
                .on("click", DashboardsMessage.ClickedHistory())
                .children(History(h), "History"),
            ),
        ),
        error && Alert(h, { children: error }),
        !board
          ? Alert(h, {
              children:
                search || folder || scope !== "active"
                  ? "No dashboards match these filters."
                  : "This dashboard is unavailable in this environment.",
            })
          : [
              board.archived
                ? h.div
                    .class("card empty")
                    .children(
                      Archive(h),
                      h.h2(board.title, " is archived"),
                      h.button
                        .on("click", DashboardsMessage.ClickedRestore({ name: board.name }))
                        .children("Restore from history"),
                    )
                : DashboardView(h, {
                    key: ref(board),
                    props: { board, session, catalog },
                    onEmit: {
                      RequestedInspect: ({ tile }) => DashboardsMessage.RequestedInspectTile({ tile }),
                    },
                  }),
              dialog === "archive" &&
                ArchiveDialog(h, { props: { boards: matches, session }, onEmit: dialogEvents }),
              dialog === "share" &&
                ShareDialog(h, { key: ref(board), props: { board, session, catalog }, onEmit: dialogEvents }),
              dialog === "history" &&
                HistoryDialog(h, { key: ref(board), props: { board, session }, onEmit: dialogEvents }),
            ],
      )
    },
  })
  .pipe(Component.provide(PinDashboard.layer))
