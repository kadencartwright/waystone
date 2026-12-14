import { css, group, type UI, handle, BindElement } from "./view"
import { Effect, Queue, Stream } from "effect"
import { screen } from "./screen"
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
import { Output, post, ref, type Board, type StudioProps } from "./studio-ui"
import { ViewControls, type DashboardInput } from "./dashboard-controls"
import { download, groupTiles, isReport, reportCSV, runReports, tileTitle } from "./dashboard-layout"
import { DashboardNote } from "./dashboard-notes"

type Loader = (index: number, force?: boolean) => Effect.Effect<Result, Error>
type Display = { result?: Result; error?: string }

function csv(filename: string, text: string) {
  download(filename + ".csv", new Blob([text], { type: "text/csv;charset=utf-8" }))
}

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

type GridProps = {
  board: Board
  load: Loader
  inspect?: (tile: Tile) => void
  drill?: (index: number) => ((label: string, series?: string) => void) | undefined
  controls?: boolean
  filters?: DashboardFilters
}

export const BoardGrid = screen(
  "BoardGrid",
  ({ board }: GridProps) => {
    const search = ""
    const tab = ""
    const collapsed = new Set(board.groups?.filter((g) => g.collapsed).map((g) => g.id))
    const node = null as HTMLDivElement | null
    const attempt = 0
    const all = false
    const revision = 0
    return { search, tab, collapsed, node, attempt, all, revision }
  },
  (ui, { board, load, inspect, drill, controls = false, filters }) => {
    const [search, find] = ui.bind("search")
    const [tab, select] = ui.bind("tab")
    const [collapsed, setCollapsed] = ui.bind("collapsed")
    const [node, setNode] = ui.bind("node")
    const attach = ui.memo(
      "grid-ref",
      () => (node: Element | null) => setNode(node instanceof HTMLDivElement ? node : null),
      [setNode],
    )
    const { busy, error, run } = ui.action()
    const groups = groupTiles(board, search)
    const tabs = board.view === "tabs"
    const active = groups.find((group) => group.id === tab) ?? groups[0]
    const displayed = tabs && active ? [active] : groups
    const open = (id: string) => tabs || !!search || !collapsed.has(id)
    const reports = displayed
      .flatMap((group) => (open(group.id) ? group.indices : []))
      .filter((index) => isReport(board.tiles[index]))
    const indices = reports
    const [attempt, tryAgain] = ui.bind("attempt")
    const [all, requestAll] = ui.bind("all")
    const deferred = indices.length > 12 && !all && typeof IntersectionObserver !== "undefined"
    const refreshes = ui.memo("refreshes", () => new Set<number>(), [load])
    const cache = ui.memo("cache", () => new Map<number, Display>(), [load])
    const [, redraw] = ui.bind("revision")
    const key = JSON.stringify(indices)
    ui.effect(
      "visible-tiles",
      Effect.gen(function* () {
        if (!node) return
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
        const execute = (index: number) =>
          load(index, refreshes.has(index)).pipe(
            Effect.match({
              onSuccess: (result): Display => ({ result }),
              onFailure: ({ message }): Display => ({ error: message }),
            }),
            Effect.map((next) => {
              refreshes.delete(index)
              cache.set(index, next)
              redraw((v) => v + 1)
            }),
          )
        const missing = indices.filter((index) => !cache.has(index))
        if (!missing.length) return
        if (!deferred) return yield* runReports(missing, visible, execute)
        // A single consumer keeps the concurrency bound across scroll events.
        // Replacing this subscription disconnects the observer and cancels active loads.
        const arrivals = Stream.callback<number[]>((queue) =>
          Effect.acquireRelease(
            Effect.sync(() => {
              const observer = new IntersectionObserver(
                (entries) => {
                  const ready: number[] = []
                  for (const entry of entries) {
                    if (!entry.isIntersecting) continue
                    observer.unobserve(entry.target)
                    ready.push(Number((entry.target as HTMLElement).dataset.report))
                  }
                  if (ready.length) Queue.offerUnsafe(queue, ready)
                },
                { rootMargin: "320px 0px" },
              )
              for (const index of missing) {
                const element = elements.get(index)
                if (element) observer.observe(element)
              }
              return observer
            }),
            (observer) => Effect.sync(() => observer.disconnect()),
          ),
        )
        yield* Stream.runForEach(arrivals, (ready) => runReports(ready, visible, execute))
      }),
      [load, key, node, cache, attempt, refreshes, deferred],
    )
    const loadAll = () => requestAll(true)
    const retry = (index: number) => {
      refreshes.add(index)
      cache.delete(index)
      tryAgain((v) => v + 1)
    }
    const pending = reports.some((i) => !cache.has(i))
    const failed = reports.some((i) => cache.get(i)?.error)
    const png = () =>
      run(
        Effect.gen(function* () {
          if (!node) return
          const failure = "Could not create an image. Try narrowing the view."
          const image = yield* Effect.tryPromise({
            try: async (signal) => {
              const { toBlob } = await import("html-to-image")
              return toBlob(node, {
                backgroundColor: "#fbfaf5",
                pixelRatio: 1.5,
                preferredFontFormat: "woff2",
                filter: (el) => !el.classList?.contains("dashboard-actions"),
                fetchRequestInit: { signal, credentials: "omit", referrerPolicy: "no-referrer" },
                includeQueryParams: true,
              })
            },
            catch: () => new Error(failure),
          })
          if (!image) return yield* Effect.fail(new Error(failure))
          download(board.name + ".png", image)
        }),
      )
    return (h) => {
      function tile(h: UI, index: number, single: boolean) {
        const item = board.tiles[index]
        const { result, error } = cache.get(index) ?? {}
        const summary = controls && inspect ? appliedFilters(board, item, filters, result?.ignored) : ""
        const query = isReport(item) && item.kind !== "experiments"
        return h.section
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
                      .on(
                        "click",
                        handle(() => retry(index)),
                      )
                      .children(RefreshCw(h)),
                  controls &&
                    result &&
                    h.button
                      .attr("type", "button")
                      .class("icon ghost")
                      .attr("title", "Download CSV")
                      .attr("aria-label", "Download " + tileTitle(item) + " CSV")
                      .on(
                        "click",
                        handle(() => csv(board.name + "-" + (index + 1), reportCSV(result))),
                      )
                      .children(Download(h)),
                  query &&
                    inspect &&
                    !item.environment &&
                    h.button
                      .class("icon ghost")
                      .attr("title", "Inspect query")
                      .attr("aria-label", "Inspect " + ref(item))
                      .on(
                        "click",
                        handle(() => inspect(item)),
                      )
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
                      Output(
                        h,
                        {
                          result,
                          mode: item.chart,
                          format: item.format,
                          annotations: board.annotations,
                          onDrill:
                            query && item.chart !== "cumulative" && !item.environment
                              ? drill?.(index)
                              : undefined,
                        },
                        String(item.id ?? index),
                      ),
                    )
                  : ResourceState(h, { error, retry: () => retry(index) }),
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
              .on(
                "input",
                handle((e) => find(e.value)),
              ),
          controls &&
            h.div.class("inline studio-wrap dashboard-actions").children(
              h.small
                .attr("aria-live", "polite")
                .children(
                  pending
                    ? reports.filter((i) => cache.has(i)).length + " of " + reports.length + " loaded"
                    : failed
                      ? "Some reports failed"
                      : "Export this view",
                ),
              deferred && pending && h.button.on("click", handle(loadAll)).children("Load all"),
              h.button
                .disabled(pending || failed || !reports.length)
                .attr("title", "Download the open reports as CSV")
                .on(
                  "click",
                  handle(() => {
                    const sections = reports.map((i) => {
                      const heading = reportCSV({
                        ...cache.get(i)!.result!,
                        columns: [tileTitle(board.tiles[i])],
                        rows: [],
                      })
                      return heading + "\r\n" + reportCSV(cache.get(i)!.result!)
                    })
                    csv(board.name, sections.join("\r\n\r\n"))
                  }),
                )
                .children("CSV"),
              h.button
                .disabled(busy || pending || !displayed.length)
                .attr("title", "Save a snapshot of the current layout")
                .on("click", handle(png))
                .children(busy ? "Preparing…" : "PNG"),
              h.button
                .disabled(pending)
                .on(
                  "click",
                  handle(() => window.print()),
                )
                .children("Print / PDF"),
            ),
        ),
        error && Alert(h, { children: error }),
        h.div
          .onMount(BindElement({ ref: attach }))
          .class("stack dashboard-content")
          .children(
            !groups.length &&
              h.p(board.tiles.length ? "No matching reports." : "This dashboard has no tiles yet."),
            tabs &&
              groups.length > 1 &&
              h.div.class("tabs").children(
                groups.map((group) =>
                  h.button
                    .attr("aria-pressed", group === active ? "true" : "false")
                    .on(
                      "click",
                      handle(() => select(group.id)),
                    )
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
                      .on(
                        "click",
                        handle(() => {
                          const next = new Set(collapsed)
                          if (next.has(group.id)) next.delete(group.id)
                          else next.add(group.id)
                          setCollapsed(next)
                        }),
                      )
                      .children(
                        open(group.id) ? ChevronDown(h) : ChevronRight(h),
                        group.title,
                        " · ",
                        String(group.indices.length),
                      ),
                  open(group.id) &&
                    h.div
                      .class("studio-grid dashboard-grid")
                      .children(group.indices.map((i) => tile(h, i, group.indices.length === 1))),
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
    }
  },
)

const Drill = screen(
  "Drill",
  (_: { heading: string; load: Effect.Effect<Result, Error>; close: () => void }) => ({
    state: {} as Display,
    attempt: 0,
  }),
  (ui, { heading, load, close }) => {
    const [state, setState] = ui.bind("state")
    const [attempt, retry] = ui.bind("attempt")
    ui.effect(
      "contributing-people",
      Effect.gen(function* () {
        setState({})
        yield* load.pipe(
          Effect.match({
            onSuccess: (result) => setState({ result }),
            onFailure: ({ message }) => setState({ error: message }),
          }),
        )
      }),
      [load, attempt],
    )
    return (h) => {
      return Modal(h, {
        title: "People behind this point",
        label: heading,
        close,
        wide: true,
        children: h.div.class("modal-body stack").children(
          state.result
            ? group(
                Output(h, { mode: "table", result: state.result }),
                h.button
                  .class("start")
                  .on(
                    "click",
                    handle(() => csv("people", reportCSV(state.result!))),
                  )
                  .children("Download CSV"),
              )
            : ResourceState(h, { error: state.error, retry: () => retry((v) => v + 1) }),
        ),
      })
    }
  },
)

export const DashboardView = screen(
  "DashboardView",
  ({
    board,
  }: Pick<StudioProps, "session" | "catalog"> & {
    board: Board
    inspect?: (tile: Tile) => void
  }) => ({
    input: {} as DashboardInput,
    expanded: !!board.variables?.length,
    attempt: 0,
    interval: 0,
    full: false,
    point: undefined as { heading: string; load: Effect.Effect<Result, Error> } | undefined,
  }),
  (ui, { board, session, catalog, inspect }) => {
    const [input, apply] = ui.bind("input")
    const [expanded, expand] = ui.bind("expanded")
    const [attempt, refresh] = ui.bind("attempt")
    const [interval, every] = ui.bind("interval")
    const [full, maximize] = ui.bind("full")
    const [point, setPoint] = ui.bind("point")
    const load = ui.memo<Loader>(
      "load",
      () => (index, force) =>
        post<Result>(session, {
          op: "tile",
          dashboard: board.name,
          version: board.version,
          index,
          ...input,
          refresh: catalog.admin && (attempt > 0 || !!force),
        }),
      [session, board, catalog.admin, input, attempt],
    )
    ui.effect(
      "auto-refresh",
      !interval
        ? Effect.void
        : Effect.forever(
            Effect.sleep(interval * 60000).pipe(
              Effect.map(() => {
                if (!document.hidden) refresh((v) => v + 1)
              }),
            ),
          ),
      [interval],
    )
    ui.observe(
      "exit-fullscreen",
      () => {
        if (!full) return
        const exit = (e: KeyboardEvent) => {
          if (e.key === "Escape" && !document.querySelector("dialog[open]")) maximize(false)
        }
        window.addEventListener("keydown", exit)
        return () => window.removeEventListener("keydown", exit)
      },
      [full],
    )
    return (h) => {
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
                .on(
                  "click",
                  handle(() => expand(!expanded)),
                )
                .children(Filter(h), Object.keys(input).length ? "Filters applied" : "Filters"),
              h.button
                .on(
                  "click",
                  handle(() => refresh((v) => v + 1)),
                )
                .children(RefreshCw(h), "Refresh reports"),
              h.select
                .class("dashboard-auto")
                .value(String(interval))
                .on(
                  "change",
                  handle((e) => every(Number(e.value))),
                )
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
                .on(
                  "click",
                  handle(() => maximize(!full)),
                )
                .children(full ? Minimize(h) : Maximize(h)),
            ),
          ),
          h.div
            .attr("hidden", !expanded ? "" : undefined)
            .class("card pad dashboard-actions")
            .children(
              ViewControls(h, {
                admin: catalog.admin,
                variables: board.variables,
                cohorts: catalog.cohorts,
                apply: (next) => {
                  apply(next)
                  refresh(0)
                },
              }),
            ),
          BoardGrid(h, {
            board,
            load,
            inspect,
            filters: input.filters,
            controls: true,
            drill: catalog.admin
              ? (index) => {
                  const item = board.tiles[index]
                  const insight = catalog.queries.find((q) => ref(q) === ref(item))?.insight
                  if (!insight || insight.formula) return
                  return (label, series) =>
                    setPoint({
                      heading: [
                        tileTitle(item),
                        insight.pathView === "journeys" ? JSON.parse(label).join(" → ") : label,
                        series,
                      ]
                        .filter(Boolean)
                        .join(" · "),
                      load: post<Result>(session, {
                        op: "drill",
                        dashboard: board.name,
                        version: board.version,
                        index,
                        ...input,
                        label,
                        series,
                      }),
                    })
                }
              : undefined,
          }),
          point && Drill(h, { ...point, close: () => setPoint(undefined) }),
        )
    }
  },
)
