import { group, handle } from "./view"
import { Effect } from "effect"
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
    return (h) => {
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
                        h.button.on("click", handle(start)).children("Build an insight"),
                      h.button
                        .class("primary")
                        .on("click", handle(create))
                        .children(Plus(h), "New dashboard"),
                    ),
                ]
              : h.p("Dashboards will appear here once an admin shares them with your team."),
          )
      const props = { session, catalog, reload, close: () => show(undefined) }
      return h.div.class("stack").children(
        h.div.class("between studio-wrap dashboard-toolbar").children(
          h.select
            .attr("aria-label", "Dashboard")
            .class("studio-picker")
            .value(board?.name ?? "")
            .on(
              "change",
              handle((e) => select(e.value)),
            )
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
          h.div.class("inline studio-wrap").children(
            board &&
              !board.archived &&
              group(
                h.button
                  .on(
                    "click",
                    handle(() => show("share")),
                  )
                  .children(Share2(h), "Share"),
                admin &&
                  !board.tiles.some((item) => item.environment) &&
                  DashboardDelivery(h, { session, board }),
                (admin || board.canEdit) &&
                  h.button
                    .on(
                      "click",
                      handle(() => edit({ board })),
                    )
                    .children(Edit3(h), "Edit"),
              ),
            admin && h.button.class("primary").on("click", handle(create)).children(Plus(h), "New dashboard"),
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
                .on(
                  "input",
                  handle((e) => find(e.value)),
                ),
            ),
            !!folders.length &&
              h.select
                .attr("aria-label", "Folder")
                .value(folder)
                .on(
                  "change",
                  handle((e) => inFolder(e.value)),
                )
                .children(
                  h.option.attr("value", "").children("All folders"),
                  folders.map((f) => h.option.key(f).children(f)),
                ),
            h.select
              .value(scope)
              .attr("aria-label", "Dashboard collection")
              .on(
                "change",
                handle((e) => setScope(e.value)),
              )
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
                    .on(
                      "click",
                      handle(() =>
                        run(
                          Effect.gen(function* () {
                            if (
                              board.shared &&
                              !confirm(
                                "Pinning changes this dashboard and revokes its external link. Continue?",
                              )
                            )
                              return
                            yield* post(session, {
                              op: "dashboard",
                              dashboard: { ...definition(board), pinned: !board.pinned },
                              expected: board.version,
                            })
                            select(board.name)
                            reload()
                          }),
                        ),
                      ),
                    )
                    .children(board.pinned ? [PinOff(h), "Unpin"] : [Pin(h), "Pin"]),
                  h.button
                    .class("ghost")
                    .on(
                      "click",
                      handle(() => {
                        clear()
                        edit({ copy: board })
                      }),
                    )
                    .children(Copy(h), board.template ? "Use template" : "Duplicate"),
                ),
              scope !== "archive" &&
                matches.length > 1 &&
                h.button
                  .class("ghost")
                  .on(
                    "click",
                    handle(() => show("archive")),
                  )
                  .children(Archive(h), "Bulk archive"),
              h.button
                .class("ghost")
                .on(
                  "click",
                  handle(() => show("history")),
                )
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
          : group(
              board.archived
                ? h.div.class("card empty").children(
                    Archive(h),
                    h.h2(board.title, " is archived"),
                    h.button
                      .on(
                        "click",
                        handle(() => {
                          select(board.name)
                          clear()
                          show("history")
                        }),
                      )
                      .children("Restore from history"),
                  )
                : DashboardView(
                    h,
                    { board, session, catalog, inspect: admin ? inspect : undefined },
                    ref(board),
                  ),
              dialog === "archive" && ArchiveDialog(h, { boards: matches, ...props }),
              dialog === "share" && ShareDialog(h, { board, ...props }, ref(board)),
              dialog === "history" && HistoryDialog(h, { board, ...props }, ref(board)),
            ),
      )
    }
  },
)
