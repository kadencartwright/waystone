import { Command, Component, Mount, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Clock, Effect, Queue, Schema, Stream, Struct } from "effect"
import { css, group, type UI } from "./view"
import { ConsoleApi, RequestError, Session } from "./api"
import { failureMessage } from "./effects"
import { ArrowUp, ArrowDown, Copy, GripVertical, Image, Plus, Text, X } from "./icons"
import type { Dashboard, Tile } from "@waystone/core/studio"
import { Modal, Alert } from "./ui"

import {
  ChartType,
  FormatType,
  Identifier,
  ParameterValues,
  identifier,
  StudioCatalogSchema,
  BoardSchema,
  TileSchema,
  ref,
  type Board,
  type Saved,
  StudioProps,
} from "./studio-ui"
import {
  commitVariables,
  FilterFields,
  VariableFields,
  FilterSchema,
  VariableSchema,
} from "./dashboard-controls"
import { groupTiles, isReport, move, newId, tileTitle } from "./dashboard-layout"
import { DashboardNote } from "./dashboard-notes"

export const BoardDraftSchema = Schema.Struct({
  board: Schema.optional(BoardSchema),
  tile: Schema.optional(TileSchema),
  copy: Schema.optional(BoardSchema),
})
export type BoardDraft = typeof BoardDraftSchema.Type
const GroupSchema = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  collapsed: Schema.optionalKey(Schema.Boolean),
})
const AnnotationSchema = Schema.Struct({ date: Schema.String, text: Schema.String })
const TeamSchema = Schema.mutable(Schema.Array(Schema.String))
const TilesSchema = Schema.mutable(Schema.Array(TileSchema))
export const DashboardSchema = Schema.Struct({
  name: Schema.String,
  title: Schema.String,
  tiles: TilesSchema,
  description: Schema.optionalKey(Schema.String),
  pinned: Schema.optionalKey(Schema.Boolean),
  tags: Schema.optionalKey(TeamSchema),
  folder: Schema.optionalKey(Schema.String),
  template: Schema.optionalKey(Schema.Boolean),
  view: Schema.optionalKey(Schema.Literals(["tabs", "sections"])),
  groups: Schema.optionalKey(Schema.mutable(Schema.Array(GroupSchema))),
  annotations: Schema.optionalKey(Schema.mutable(Schema.Array(AnnotationSchema))),
  variables: Schema.optionalKey(Schema.mutable(Schema.Array(VariableSchema))),
  filters: Schema.optionalKey(FilterSchema),
  access: Schema.optionalKey(Schema.Literals(["team", "private"])),
  viewers: Schema.optionalKey(TeamSchema),
  editors: Schema.optionalKey(TeamSchema),
  archived: Schema.optionalKey(Schema.Boolean),
})
const tileFor = (q: Saved): Tile => ({
  name: q.name,
  version: q.version,
  values: {},
  chart: q.insight?.retentionView === "grid" ? "heatmap" : q.chart,
  ...(q.format ? { format: q.format } : {}),
})
const widget = (kind: "text" | "image" | "experiments"): Tile => ({
  name: kind,
  kind,
  version: 1,
  chart: "table",
  values: {},
})

// Never round-trip computed permissions, timestamps, or a share state in a write.
export function definition({ version, createdAt, canEdit, shared, ...board }: Board): Dashboard {
  return board
}

function initialDraft(draft: BoardDraft, queries: Saved[]): Dashboard {
  const { board, tile, copy } = draft
  const base = copy ?? board
  const data = base ? definition(base) : { title: "", name: "", tiles: [] }
  const title = copy ? copy.title.slice(0, 95) + " copy" : data.title
  const tiles = tile
    ? [...data.tiles, { ...tile, id: newId(data.tiles) }]
    : base
      ? data.tiles
      : queries.length
        ? [tileFor(queries[0])]
        : []
  return {
    ...data,
    ...(copy
      ? {
          name: identifier(title),
          template: false,
          archived: false,
          pinned: false,
          access: "private" as const,
          viewers: [],
          editors: [],
        }
      : {}),
    title,
    tiles: tiles.map((item, i) => (item.id && !copy ? item : { ...item, id: "draft_" + i })),
  }
}

const Dimensions = { width: Schema.Number, height: Schema.Number }
// The host owns pointer capture and geometry. No Element or pointer event
// enters a Model, message, history entry or Command.
const TrackResize = Mount.makeStream("TrackResize", {}, (handle: HTMLElement) =>
  Stream.callback<{ width: number; height: number }>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const start = (event: PointerEvent) => handle.setPointerCapture(event.pointerId)
        const resize = (event: PointerEvent) => {
          const tile = handle.parentElement
          if (!tile?.parentElement || !handle.hasPointerCapture(event.pointerId)) return
          const unit = (tile.parentElement.getBoundingClientRect().width + 8) / 12
          const bounds = tile.getBoundingClientRect()
          const clamp = (n: number) => Math.max(1, Math.min(12, Math.round(n)))
          Queue.offerUnsafe(queue, {
            width: clamp((event.clientX - bounds.left + 8) / unit),
            height: clamp((event.clientY - bounds.top + 8) / 36),
          })
        }
        handle.addEventListener("pointerdown", start)
        handle.addEventListener("pointermove", resize)
        return () => {
          handle.removeEventListener("pointerdown", start)
          handle.removeEventListener("pointermove", resize)
        }
      }),
      (release) => Effect.sync(release),
    ),
  ),
)

const Position = { index: Schema.Number }
const LayoutPreviewMessage = UiSchema.TaggedEnum({
  StartedDrag: Position,
  EnteredTarget: Position,
  EndedDrag: {},
  DroppedTile: { ...Position, group: Schema.String },
  ResizedTile: { ...Position, ...Dimensions },
  ClickedTile: Position,
})
const LayoutPreviewEvents = UiSchema.TaggedEnum({
  ChangedTiles: { tiles: TilesSchema },
  RequestedFocus: Position,
})
const LayoutPreview = Html.component({
  name: "LayoutPreview",
  props: Schema.Struct({ value: DashboardSchema }),
  model: Schema.Struct({ source: Schema.NullOr(Schema.Number), target: Schema.NullOr(Schema.Number) }),
  message: LayoutPreviewMessage,
  events: LayoutPreviewEvents,
}).make({
  init: () => ({ source: null, target: null }),
  update: {
    StartedDrag: ($, { index }) => $.evolve({ source: index }),
    EnteredTarget: ($, { index }) => $.evolve({ target: index }),
    EndedDrag: ($) => $.evolve({ source: null, target: null }),
    DroppedTile: ($, { index, group }) => {
      const { source } = $.model
      if (source === null) return $.model
      const tiles = move($.props.value.tiles, source, index)
      const { group: previous, ...tile } = tiles[index]
      tiles[index] = group ? { ...tile, group } : tile
      return $.evolve({ source: null, target: null }).emit(LayoutPreviewEvents.ChangedTiles({ tiles }))
    },
    ResizedTile: ($, { index, width, height }) => {
      const { tiles } = $.props.value
      return width === tiles[index].width && height === tiles[index].height
        ? $.model
        : $.emit(
            LayoutPreviewEvents.ChangedTiles({
              tiles: tiles.map((tile, i) => (i === index ? { ...tile, width, height } : tile)),
            }),
          )
    },
    ClickedTile: ($, { index }) => $.emit(LayoutPreviewEvents.RequestedFocus({ index })),
  },
  view: (h, { target }) => {
    const { value } = h.props
    return h.div.class("dashboard-plan").children(
      h.small(
        "Drag a tile to move it. Pull the lower corner to resize. Select a title to edit its settings.",
      ),
      groupTiles(value, "").map((group) =>
        h.div.key(group.id).children(
          group.id && h.h3(group.title),
          h.div.class("dashboard-map").children(
            group.indices.map((i) => {
              const item = value.tiles[i]
              return h.div
                .class("inline")
                .attr("data-drop", String(target === i))
                .prop(
                  "style",
                  css({
                    gridColumn: "span " + (item.width ?? (group.indices.length === 1 ? 12 : 6)),
                    gridRow: "span " + (item.height ?? 2),
                  }),
                )
                .dropTarget({ accepts: ["application/x-waystone-tile"], dropEffect: "move" })
                .on("dragenter", LayoutPreviewMessage.EnteredTarget({ index: i }))
                .on("drop", LayoutPreviewMessage.DroppedTile({ index: i, group: group.id }))
                .key(String(item.id ?? ""))
                .children(
                  h.span
                    .draggable({ "application/x-waystone-tile": String(i) }, { effectAllowed: "move" })
                    .on("dragstart", LayoutPreviewMessage.StartedDrag({ index: i }))
                    .on("dragend", LayoutPreviewMessage.EndedDrag())
                    .children(GripVertical(h)),
                  h.button
                    .attr("type", "button")
                    .class("ghost")
                    .on("click", LayoutPreviewMessage.ClickedTile({ index: i }))
                    .children(String(i + 1), ". ", tileTitle(item)),
                  h.span
                    .class("dashboard-resize")
                    .attr("title", "Resize tile")
                    .onMount(
                      TrackResize().pipe(
                        Mount.map(({ width, height }) =>
                          LayoutPreviewMessage.ResizedTile({ index: i, width, height }),
                        ),
                      ),
                    ),
                )
            }),
          ),
        ),
      ),
    )
  },
})
const RevealTile = Mount.make("RevealTile", {}, (element: HTMLDetailsElement) =>
  Effect.sync(() => {
    element.open = true
    element.scrollIntoView({ block: "center" })
    element.querySelector("summary")?.focus({ preventScroll: true })
  }),
)
function TileEditor<M>(
  h: UI<M>,
  {
    value,
    change,
    reveal,
    index,
    admin,
    catalog,
  }: {
    value: Dashboard
    change: (tiles: Tile[]) => M
    reveal?: M | undefined
    index: number
    admin: boolean
    catalog?: StudioProps["catalog"] | undefined
  },
) {
  const { tiles } = value
  const item = tiles[index]
  const queries = catalog?.queries ?? []
  const query = queries.find((q) => ref(q) === ref(item))
  const replace = (tile: Tile) => change(tiles.map((other, i) => (index === i ? tile : other)))
  const set = (updates: Partial<Tile>) => replace({ ...item, ...updates })
  const label = isReport(item) ? "Report" : item.kind === "image" ? "Image" : "Note"
  const position = index + 1
  const groups = value.groups ?? []
  const exposed = admin && item.kind !== "experiments"
  const details = reveal ? h.details.onMount(RevealTile().pipe(Mount.map(() => reveal))) : h.details
  return details
    .attr("open", tiles.length === 1 ? "" : undefined)
    .class("dashboard-edit-card")
    .attr("id", "tile-" + item.id)
    .children(
      h.summary(
        h.strong(label, " ", String(position)),
        h.span.class("grow").children(tileTitle(item)),
        h.small(String(item.width ?? "Auto"), " × ", String(item.height ?? "Auto")),
      ),
      h.div.class("stack").children(
        h.div.class("inline studio-wrap").children(
          h.button
            .attr("type", "button")
            .class("icon")
            .disabled(index === 0)
            .attr("aria-label", "Move report " + position + " up")
            .on("click", () => change(move(tiles, index, index - 1)))
            .children(ArrowUp(h)),
          h.button
            .attr("type", "button")
            .class("icon")
            .disabled(index === tiles.length - 1)
            .attr("aria-label", "Move report " + position + " down")
            .on("click", () => change(move(tiles, index, index + 1)))
            .children(ArrowDown(h)),
          (admin || !isReport(item)) &&
            h.button
              .attr("type", "button")
              .disabled(tiles.length >= 100)
              .on("click", () =>
                change([
                  ...tiles.slice(0, index + 1),
                  { ...item, id: newId(tiles) },
                  ...tiles.slice(index + 1),
                ]),
              )
              .children(Copy(h), "Duplicate tile"),
          h.button
            .attr("type", "button")
            .class("icon")
            .attr("aria-label", "Remove report " + position)
            .on("click", () => change(tiles.filter((_, i) => i !== index)))
            .children(X(h)),
        ),
        h.div.class("studio-fields").children(
          h.label(
            label,
            " title",
            h.input
              .value(item.title ?? "")
              .attr("maxlength", "100")
              .attr("required", item.kind === "image" ? "" : undefined)
              .attr("placeholder", item.kind === "image" ? "Image description" : "Optional")
              .on("input", (e) =>
                e.value ? set({ title: e.value }) : replace(Struct.omit(item, ["title"])),
              ),
          ),
          !!groups.length &&
            h.label(
              value.view === "tabs" ? "Tab" : "Section",
              h.select
                .value(item.group ?? "")
                .on("change", (e) =>
                  e.value ? set({ group: e.value }) : replace(Struct.omit(item, ["group"])),
                )
                .children(
                  h.option.attr("value", "").children("Overview"),
                  groups.map((g) => h.option.attr("value", g.id).key(g.id).children(g.title)),
                ),
            ),
          (["width", "height"] as const).map((key) =>
            h.label.key(key).children(
              key === "width" ? "Width (columns)" : "Height (units)",
              h.select
                .value(String(item[key] ?? ""))
                .on("change", (e) =>
                  e.value ? set({ [key]: Number(e.value) }) : replace(Struct.omit(item, [key])),
                )
                .children(
                  h.option.attr("value", "").children("Auto"),
                  Array.from({ length: 12 }, (_, i) => h.option.key(String(i)).children(String(i + 1))),
                ),
            ),
          ),
        ),
        item.kind === "text"
          ? group(
              h.label(
                "Markdown",
                h.textarea
                  .attr("rows", "4")
                  .attr("maxlength", "16000")
                  .attr("required", "")
                  .value(item.text ?? "")
                  .on("input", (e) => set({ text: e.value }))
                  .attr(
                    "placeholder",
                    "# Heading, **bold**, *italic*, [link](https://…), lists, --- divider and inline code",
                  ),
              ),
              DashboardNote(h, { text: item.text || "" }),
            )
          : item.kind === "image"
            ? h.label(
                "Image URL",
                h.input
                  .attr("type", "url")
                  .attr("required", "")
                  .attr("maxlength", "2048")
                  .attr("pattern", "https://.+")
                  .attr("placeholder", "https://…")
                  .value(item.url ?? "")
                  .on("input", (e) => set({ url: e.value })),
              )
            : group(
                h.div.class("studio-fields").children(
                  exposed &&
                    h.label(
                      "Saved query",
                      item.environment && " · " + item.environment,
                      h.select
                        .attr("required", "")
                        .value(ref(item))
                        .on("change", (e) => {
                          const next = tileFor(queries.find((q) => ref(q) === e.value)!)
                          return replace({
                            ...next,
                            ...Struct.pick(item, ["id", "group", "width", "height", "environment"]),
                            ...(item.title !== undefined && item.title !== query?.title
                              ? { title: item.title }
                              : {}),
                          })
                        })
                        .children(
                          !query && h.option.attr("value", ref(item)).children(ref(item)),
                          queries.map((q) =>
                            h.option.attr("value", ref(q)).key(ref(q)).children(q.title, " · ", ref(q)),
                          ),
                        ),
                    ),
                  item.kind !== "experiments" &&
                    group(
                      ChartType(h, { value: item.chart, change: (chart) => set({ chart }) }),
                      FormatType(h, { value: item.format, change: (format) => set({ format }) }),
                    ),
                ),
                exposed &&
                  item.environment &&
                  !catalog &&
                  h.small(
                    "Load reports from ",
                    item.environment,
                    " under Other environments to change this query or its parameters.",
                  ),
                exposed &&
                  query &&
                  group(
                    ParameterValues(h, {
                      params: Object.fromEntries(
                        Object.entries(query.params).filter(([key]) => !item.bindings?.[key]),
                      ),
                      values: item.values,
                      change: (values) => set({ values }),
                    }),
                    !!value.variables?.length &&
                      h.div.class("studio-fields").children(
                        Object.keys(query.params).map((key) =>
                          h.label.key(key).children(
                            "Bind :",
                            key,
                            h.select
                              .value(item.bindings?.[key] ?? "")
                              .on("change", (e) => {
                                const bindings = { ...item.bindings }
                                const values = { ...item.values }
                                if (e.value) {
                                  bindings[key] = e.value
                                  const control = value.variables!.find((v) => v.key === e.value)!
                                  const defaultValue =
                                    control.options?.find((o) => o.value === control.default)?.values?.[
                                      key
                                    ] ?? control.default
                                  if (defaultValue !== null) values[key] = defaultValue
                                } else delete bindings[key]
                                return set({ bindings, values })
                              })
                              .children(
                                h.option.attr("value", "").children("Fixed value"),
                                value.variables!.map((variable, i) =>
                                  h.option
                                    .attr("value", variable.key)
                                    .key(String(i))
                                    .children(variable.label),
                                ),
                              ),
                          ),
                        ),
                      ),
                    query.insight &&
                      h.details(
                        h.summary("Report filters"),
                        h.div.class("stack").children(
                          h.label.class("dashboard-check").children(
                            h.input
                              .attr("type", "checkbox")
                              .checked(!!item.ignoreFilters)
                              .on("input", (e) => set({ ignoreFilters: e.checked })),
                            "Ignore dashboard filters",
                          ),
                          FilterFields(h, {
                            value: item.filters ?? {},
                            change: (filters) => set({ filters }),
                            admin: true,
                            cohorts: catalog?.cohorts,
                          }),
                        ),
                      ),
                  ),
              ),
      ),
    )
}

const DashboardEditorMessage = UiSchema.TaggedEnum({
  ClickedClose: {},
  SubmittedDashboard: {},
  SelectedDestination: { name: Schema.String },
  EditedDashboard: { data: DashboardSchema },
  UpdatedTags: { tags: Schema.String },
  UpdatedEnvironment: { env: Schema.String },
  ClickedLoadReports: {},
  PickedRemoteReport: { ref: Schema.String },
  AddedTile: { tile: TileSchema },
  ChangedLayoutTiles: { tiles: TilesSchema },
  RequestedLayoutFocus: Position,
  CompletedRevealTile: {},
  ClickedAddAnnotation: {},
  CompletedReadToday: { date: Schema.String },
  SucceededSaveDashboard: { name: Schema.String },
  FailedSaveDashboard: { error: Schema.String },
})
const DashboardEditorEvents = UiSchema.TaggedEnum({ Saved: { name: Schema.String }, RequestedClose: {} })
const ReadToday = Command.make("ReadToday", {}, () =>
  Clock.currentTimeMillis.pipe(
    Effect.map((now) =>
      DashboardEditorMessage.CompletedReadToday({ date: new Date(now).toISOString().slice(0, 10) }),
    ),
  ),
)
export class SaveDashboard extends Command.Service<SaveDashboard>()("dashboards/SaveDashboard", {
  args: { session: Session, expected: Schema.Number, dashboard: DashboardSchema },
  success: DashboardEditorMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { post } = yield* ConsoleApi
      return ({ session, expected, dashboard }) =>
        post(session, { op: "dashboard", expected, dashboard }).pipe(
          Effect.matchCause({
            onSuccess: () => DashboardEditorMessage.SucceededSaveDashboard({ name: dashboard.name }),
            onFailure: (cause) =>
              DashboardEditorMessage.FailedSaveDashboard({ error: failureMessage(cause) }),
          }),
        )
    }),
  )
}
class GetRemoteCatalog extends Query.Service<GetRemoteCatalog>()("dashboards/GetRemoteCatalog", {
  args: { session: Session, env: Schema.String, attempt: Schema.Number },
  success: StudioCatalogSchema,
  error: RequestError,
  staleTime: 0,
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { read } = yield* ConsoleApi
      return ({ session, env }) => read(StudioCatalogSchema)({ ...session, env }, "studio")
    }),
  )
}
export const DashboardEditor = Html.component({
  name: "DashboardEditor",
  props: Schema.Struct({ ...StudioProps, draft: BoardDraftSchema, owner: Schema.optional(Schema.Boolean) }),
  model: Schema.Struct({
    board: Schema.NullOr(BoardSchema),
    data: DashboardSchema,
    tags: Schema.String,
    env: Schema.String,
    loaded: Schema.Record(Schema.String, Schema.Number),
    focus: Schema.NullOr(Schema.String),
    busy: Schema.Boolean,
    error: Schema.String,
  }),
  message: DashboardEditorMessage,
  events: DashboardEditorEvents,
  queries: {
    remote: {
      queryMany: GetRemoteCatalog,
      args: ({ props, model }) =>
        Object.entries(model.loaded).map(([env, attempt]) => ({ session: props.session, env, attempt })),
    },
  },
})
  .make({
    init: ({ props: { draft, catalog } }) => {
      const data = initialDraft(draft, catalog.queries)
      return {
        board: draft.board ?? null,
        data,
        tags: data.tags?.join(", ") ?? "",
        env: data.tiles.find((t) => t.environment)?.environment ?? "",
        loaded: {},
        focus: null,
        busy: false,
        error: "",
      }
    },
    update: ($, message) => {
      const { session, catalog, draft } = $.props
      const { board, data, tags, env, busy } = $.model
      // A drag or a clock command may have started before the form became inert.
      if (busy && message._tag !== "SucceededSaveDashboard" && message._tag !== "FailedSaveDashboard")
        return $.model
      const add = (tile: Tile) => {
        const focus = newId(data.tiles)
        return $.evolve({ data: { ...data, tiles: [...data.tiles, { ...tile, id: focus }] }, focus })
      }
      return DashboardEditorMessage.match(message, {
        ClickedClose: () => $.emit(DashboardEditorEvents.RequestedClose()),
        SubmittedDashboard: () => {
          const variables = commitVariables(data.variables ?? [])
          if (!variables) return $.evolve({ error: "Fix the invalid parameter overrides before saving." })
          const dashboard = catalog.admin
            ? {
                ...data,
                tags: [
                  ...new Set(
                    tags
                      .split(",")
                      .map((t) => t.trim())
                      .filter(Boolean),
                  ),
                ],
              }
            : data
          return $.evolve({ busy: true, error: "" }).run(
            SaveDashboard.make({
              session,
              dashboard: data.variables ? { ...dashboard, variables } : dashboard,
              expected: board?.version ?? 0,
            }),
          )
        },
        SelectedDestination: ({ name }) => {
          const target = catalog.dashboards.find((d) => d.name === name)
          return $.evolve({
            board: target ?? null,
            data: initialDraft({ board: target, tile: draft.tile }, catalog.queries),
            tags: target?.tags?.join(", ") ?? "",
          })
        },
        EditedDashboard: ({ data }) => $.evolve({ data }),
        UpdatedTags: ({ tags }) => $.evolve({ tags }),
        UpdatedEnvironment: ({ env }) => $.evolve({ env }),
        ClickedLoadReports: () =>
          $.evolve({ loaded: (loaded) => ({ ...loaded, [env]: (loaded[env] ?? 0) + 1 }) }),
        PickedRemoteReport: ({ ref: key }) => {
          const response = $.queries.remote.find((r) => r.args.env === env)?.result
          const query = response?._tag === "Success" && response.value.queries.find((q) => ref(q) === key)
          return query ? add({ ...tileFor(query), environment: env }) : $.model
        },
        AddedTile: ({ tile }) => add(tile),
        ChangedLayoutTiles: ({ tiles }) => $.evolve({ data: { ...data, tiles } }),
        RequestedLayoutFocus: ({ index }) => $.evolve({ focus: data.tiles[index].id ?? null }),
        CompletedRevealTile: () => $.evolve({ focus: null }),
        ClickedAddAnnotation: () => $.run(ReadToday.make()),
        CompletedReadToday: ({ date }) =>
          $.evolve({ data: { ...data, annotations: [...(data.annotations ?? []), { date, text: "" }] } }),
        SucceededSaveDashboard: ({ name }) =>
          $.evolve({ busy: false }).emit(DashboardEditorEvents.Saved({ name })),
        FailedSaveDashboard: ({ error }) => $.evolve({ busy: false, error }),
      })
    },
    view: (h, { board, data, tags, env, focus, busy, error }) => {
      const { session, catalog, draft, owner = false } = h.props
      const { tile, copy } = draft
      const { admin } = catalog
      const { name, title, tiles, view = "sections", groups = [], annotations = [], variables = [] } = data
      const remote = new Map(
        h.queries.remote.flatMap(({ args, result }) =>
          result._tag === "Success" ? [[args.env, result.value] as const] : [],
        ),
      )
      const other = remote.get(env)
      const remoteAction = h.queries.remote.find((entry) => entry.args.env === env)?.result
      const set = (next: Partial<Dashboard>) =>
        DashboardEditorMessage.EditedDashboard({ data: { ...data, ...next } })
      const add = (tile: Tile) => DashboardEditorMessage.AddedTile({ tile })
      return Modal(h, {
        title: tile
          ? "Add to dashboard"
          : board
            ? "Edit dashboard"
            : copy
              ? "Copy dashboard"
              : "New dashboard",
        wide: true,
        close: busy ? undefined : DashboardEditorMessage.ClickedClose(),
        children: h.form
          .class("dashboard-editor")
          .attr("inert", busy ? "" : undefined)
          .attr("aria-busy", busy ? "true" : undefined)
          .on("submit", DashboardEditorMessage.SubmittedDashboard())
          .children(
            h.div.class("stack modal-body").children(
              tile &&
                h.label(
                  "Destination",
                  h.select
                    .value(board?.name ?? "")
                    .on("change", (e) => DashboardEditorMessage.SelectedDestination({ name: e.value }))
                    .children(
                      h.option.attr("value", "").children("Create a dashboard"),
                      catalog.dashboards
                        .filter((d) => !d.archived)
                        .map((d) =>
                          h.option
                            .attr("value", d.name)
                            .disabled(d.tiles.length >= 100)
                            .key(d.name)
                            .children(d.title),
                        ),
                    ),
                ),
              board?.shared &&
                Alert(h, { children: "Saving a new revision revokes the current external link and embed." }),
              copy && h.p("This copy starts private. Changes to the original dashboard won’t affect it."),
              h.div.class("columns").children(
                h.label(
                  "Dashboard title",
                  h.input
                    .attr("required", "")
                    .attr("maxlength", "100")
                    .value(title)
                    .on("input", (e) =>
                      set({
                        title: e.value,
                        name: !board && name === identifier(title) ? identifier(e.value) : name,
                      }),
                    ),
                ),
                Identifier(h, {
                  label: "Dashboard key",
                  value: name,
                  change: (name) => set({ name }),
                  locked: !!board,
                }),
              ),
              h.label(
                "Description",
                h.input
                  .attr("maxlength", "4096")
                  .value(data.description ?? "")
                  .on("input", (e) =>
                    e.value
                      ? set({ description: e.value })
                      : DashboardEditorMessage.EditedDashboard({ data: Struct.omit(data, ["description"]) }),
                  ),
              ),
              admin &&
                h.details(
                  h.summary("Organization and access"),
                  h.div.class("stack").children(
                    h.div.class("studio-fields").children(
                      h.label(
                        "Folder",
                        h.input
                          .attr("maxlength", "100")
                          .value(data.folder ?? "")
                          .on("input", (e) =>
                            e.value
                              ? set({ folder: e.value })
                              : DashboardEditorMessage.EditedDashboard({
                                  data: Struct.omit(data, ["folder"]),
                                }),
                          ),
                      ),
                      h.label(
                        "Tags",
                        h.input
                          .value(tags)
                          .attr("placeholder", "Comma separated")
                          .on("input", (e) => DashboardEditorMessage.UpdatedTags({ tags: e.value })),
                      ),
                      h.label(
                        "Access",
                        h.select
                          .value(data.access ?? "team")
                          .on("change", (e) => set({ access: e.value === "private" ? "private" : "team" }))
                          .children(
                            h.option.attr("value", "team").children("Anyone on the team"),
                            h.option.attr("value", "private").children("Admins and invited members"),
                          ),
                      ),
                    ),
                    h.div.class("inline studio-wrap").children(
                      h.label.class("dashboard-check").children(
                        h.input
                          .attr("type", "checkbox")
                          .checked(!!data.pinned)
                          .on("input", (e) => set({ pinned: e.checked })),
                        "Pin dashboard",
                      ),
                      h.label.class("dashboard-check").children(
                        h.input
                          .attr("type", "checkbox")
                          .checked(!!data.template)
                          .on("input", (e) => set({ template: e.checked })),
                        "Offer as template",
                      ),
                    ),
                  ),
                ),
              !!admin &&
                h.details(
                  h.summary("Default filters and controls"),
                  h.div.class("stack").children(
                    FilterFields(h, {
                      admin: true,
                      cohorts: catalog.cohorts,
                      value: data.filters ?? {},
                      change: (filters) => set({ filters }),
                    }),
                    VariableFields(h, {
                      variables,
                      change: (next, rename) => {
                        return set({
                          variables: next,
                          tiles: !rename
                            ? tiles
                            : tiles.map((item) => {
                                if (!item.bindings) return item
                                const bindings = { ...item.bindings }
                                for (const [key, value] of Object.entries(bindings))
                                  if (value === rename.from) {
                                    if (rename.to === undefined) delete bindings[key]
                                    else bindings[key] = rename.to
                                  }
                                return { ...item, bindings }
                              }),
                        })
                      },
                    }),
                  ),
                ),
              h.details(
                h.summary("Sections, tabs and annotations"),
                h.div.class("stack").children(
                  h.label(
                    "Layout",
                    h.select
                      .value(view)
                      .on("change", (e) => set({ view: e.value === "tabs" ? "tabs" : "sections" }))
                      .children(
                        h.option.attr("value", "sections").children("Collapsible sections"),
                        h.option.attr("value", "tabs").children("Tabs"),
                      ),
                  ),
                  groups.map((g, i) =>
                    h.div
                      .class("inline bottom studio-wrap")
                      .key(g.id)
                      .children(
                        h.label.class("grow").children(
                          view === "tabs" ? "Tab" : "Section",
                          " name",
                          h.input
                            .attr("required", "")
                            .value(g.title)
                            .on("input", (e) =>
                              set({
                                groups: groups.map((s, j) => (j === i ? { ...g, title: e.value } : s)),
                              }),
                            ),
                        ),
                        view === "sections" &&
                          h.label.class("dashboard-check").children(
                            h.input
                              .attr("type", "checkbox")
                              .checked(!!g.collapsed)
                              .on("input", (e) =>
                                set({
                                  groups: groups.map((s, j) =>
                                    j === i ? { ...g, collapsed: e.checked } : s,
                                  ),
                                }),
                              ),
                            "Start closed",
                          ),
                        h.button
                          .attr("type", "button")
                          .class("icon")
                          .disabled(!i)
                          .attr("aria-label", "Move group up")
                          .on("click", () => set({ groups: move(groups, i, i - 1) }))
                          .children(ArrowUp(h)),
                        h.button
                          .attr("type", "button")
                          .class("icon")
                          .attr("aria-label", "Remove group")
                          .on("click", () =>
                            set({
                              groups: groups.filter((_, j) => j !== i),
                              tiles: tiles.map((t) => (t.group === g.id ? Struct.omit(t, ["group"]) : t)),
                            }),
                          )
                          .children(X(h)),
                      ),
                  ),
                  h.button
                    .attr("type", "button")
                    .class("start")
                    .disabled(groups.length >= 50)
                    .on("click", () => set({ groups: [...groups, { id: newId(groups), title: "" }] }))
                    .children(Plus(h), view === "tabs" ? "Add tab" : "Add section"),
                  !!groups.length &&
                    h.small("Assign tiles to each group in tile settings. Empty groups stay hidden."),
                  annotations.map((entry, i) =>
                    h.div
                      .class("inline bottom studio-wrap")
                      .key(String(i))
                      .children(
                        h.label(
                          "Date",
                          h.input
                            .attr("required", "")
                            .attr("type", "date")
                            .value(entry.date)
                            .on("input", (e) =>
                              set({
                                annotations: annotations.map((a, j) =>
                                  i === j ? { ...a, date: e.value } : a,
                                ),
                              }),
                            ),
                        ),
                        h.label.class("grow").children(
                          "Annotation",
                          h.input
                            .attr("required", "")
                            .attr("maxlength", "1000")
                            .value(entry.text)
                            .on("input", (e) =>
                              set({
                                annotations: annotations.map((a, j) =>
                                  i === j ? { ...a, text: e.value } : a,
                                ),
                              }),
                            ),
                        ),
                        h.button
                          .attr("type", "button")
                          .class("icon")
                          .attr("aria-label", "Remove annotation")
                          .on("click", () => set({ annotations: annotations.filter((_, j) => i !== j) }))
                          .children(X(h)),
                      ),
                  ),
                  h.button
                    .attr("type", "button")
                    .class("start")
                    .disabled(annotations.length >= 100)
                    .on("click", DashboardEditorMessage.ClickedAddAnnotation())
                    .children(Plus(h), "Add annotation"),
                ),
              ),
              h.div.class("between").children(h.h3("Tiles"), h.small(String(tiles.length), " of 100")),
              tiles.length > 1 &&
                LayoutPreview(h, {
                  props: { value: data },
                  onEmit: {
                    ChangedTiles: ({ tiles }) => DashboardEditorMessage.ChangedLayoutTiles({ tiles }),
                    RequestedFocus: ({ index }) => DashboardEditorMessage.RequestedLayoutFocus({ index }),
                  },
                }),
              tiles.map((item, i) =>
                TileEditor(h, {
                  value: data,
                  change: (tiles) => set({ tiles }),
                  index: i,
                  reveal: focus === item.id ? DashboardEditorMessage.CompletedRevealTile() : undefined,
                  catalog: item.environment ? remote.get(item.environment) : catalog,
                  admin,
                }).key(String(item.id ?? "")),
              ),
              h.fieldset
                .class("inline studio-wrap")
                .disabled(tiles.length >= 100)
                .children(
                  admin &&
                    !!catalog.queries.length &&
                    h.button
                      .attr("type", "button")
                      .on("click", () => add(tileFor(catalog.queries[0])))
                      .children(Plus(h), "Add report"),
                  h.button
                    .attr("type", "button")
                    .on("click", () => add(widget("text")))
                    .children(Text(h), "Add note"),
                  h.button
                    .attr("type", "button")
                    .on("click", () => add(widget("image")))
                    .children(Image(h), "Add image"),
                  admin &&
                    h.button
                      .attr("type", "button")
                      .on("click", () => add(widget("experiments")))
                      .children(Plus(h), "Experiments"),
                ),
              admin &&
                owner &&
                h.details(
                  h.summary("Other environments"),
                  h.div.class("stack").children(
                    h.p(
                      "Adding a report from another environment restricts this dashboard to owners. External links and subscriptions are unavailable.",
                    ),
                    h.div.class("inline studio-wrap bottom").children(
                      h.label.class("grow").children(
                        "Environment name",
                        h.input
                          .value(env)
                          .attr("placeholder", "staging")
                          .on("input", (e) => DashboardEditorMessage.UpdatedEnvironment({ env: e.value })),
                      ),
                      h.button
                        .attr("type", "button")
                        .disabled(
                          env === session.env || remoteAction?.waiting || !/^[a-z][a-z0-9-]{0,47}$/.test(env),
                        )
                        .on("click", DashboardEditorMessage.ClickedLoadReports())
                        .children("Load reports"),
                    ),
                    remoteAction?._tag === "Failure" &&
                      Alert(h, { children: failureMessage(remoteAction.cause) }),
                    other &&
                      (other.queries.length
                        ? h.label(
                            "Add a report from ",
                            env,
                            h.select
                              .value("")
                              .disabled(tiles.length >= 100)
                              .on("change", (e) =>
                                DashboardEditorMessage.PickedRemoteReport({ ref: e.value }),
                              )
                              .children(
                                h.option.attr("value", "").children("Choose a report"),
                                other.queries.map((q) =>
                                  h.option.attr("value", ref(q)).key(ref(q)).children(q.title, " · ", ref(q)),
                                ),
                              ),
                          )
                        : h.small("No reports in ", env, ".")),
                  ),
                ),
            ),
            h.footer(
              error && Alert(h, { children: error }),
              h.button
                .attr("type", "button")
                .disabled(busy)
                .on("click", DashboardEditorMessage.ClickedClose())
                .children("Cancel"),
              h.button.class("primary").disabled(busy).children("Save dashboard"),
            ),
          ),
      })
    },
  })
  .pipe(Component.provide([GetRemoteCatalog.layer, SaveDashboard.layer]))
