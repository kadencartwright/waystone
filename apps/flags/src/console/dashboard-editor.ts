import { css, group, type UI, type DomEvent, handle } from "./view"
import { Effect } from "effect"
import { screen } from "./screen"
import type { PointerEvent } from "./view"
import { ArrowUp, ArrowDown, Copy, GripVertical, Image, Plus, Text, X } from "./icons"
import type { Dashboard, Tile } from "../core/studio"
import { Modal, Alert } from "./ui"
import { request } from "./api"
import {
  ChartType,
  FormatType,
  Identifier,
  ParameterValues,
  identifier,
  post,
  ref,
  type Board,
  type Saved,
  type StudioProps,
} from "./studio-ui"
import { FilterFields, VariableFields } from "./dashboard-controls"
import { groupTiles, isReport, move, newId, tileTitle } from "./dashboard-layout"
import { DashboardNote } from "./dashboard-notes"

export type BoardDraft = { board?: Board; tile?: Tile; copy?: Board }
const tileFor = (q: Saved): Tile => ({
  name: q.name,
  version: q.version,
  values: {},
  chart: q.insight?.retentionView === "grid" ? "heatmap" : q.chart,
  format: q.format,
  id: newId(),
})
const widget = (kind: "text" | "image" | "experiments"): Tile => ({
  id: newId(),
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
    ? [...data.tiles, { ...tile, id: newId() }]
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
    tiles: tiles.map((item) => (item.id && !copy ? item : { ...item, id: newId() })),
  }
}

const LayoutPreview = screen(
  "LayoutPreview",
  (_: { value: Dashboard; change: (items: Tile[]) => void; focus: (i: number) => void }) => ({
    target: undefined as number | undefined,
    source: undefined as number | undefined,
  }),
  (ui, { value, change, focus }) => {
    const [target, over] = ui.bind("target")
    const [source, drag] = ui.bind("source")
    const resize = (e: PointerEvent<HTMLSpanElement>, i: number) => {
      if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
      const tile = e.currentTarget.parentElement!
      const unit = (tile.parentElement!.getBoundingClientRect().width + 8) / 12
      const width = Math.max(
        1,
        Math.min(12, Math.round((e.clientX - tile.getBoundingClientRect().left + 8) / unit)),
      )
      const height = Math.max(
        1,
        Math.min(12, Math.round((e.clientY - tile.getBoundingClientRect().top + 8) / 36)),
      )
      if (width !== value.tiles[i].width || height !== value.tiles[i].height)
        change(value.tiles.map((t, j) => (i === j ? { ...t, width, height } : t)))
    }
    return (h) => {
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
                  .prop("ondragover", (e: DomEvent<HTMLDivElement, globalThis.DragEvent>) => {
                    if (source !== undefined) {
                      e.preventDefault()
                      over(i)
                    }
                  })
                  .prop("ondrop", (e: DomEvent<HTMLDivElement, globalThis.DragEvent>) => {
                    e.preventDefault()
                    if (source === undefined) return
                    const next = move(value.tiles, source, i)
                    next[i] = { ...next[i], group: group.id || undefined }
                    change(next)
                    over(undefined)
                    drag(undefined)
                  })
                  .key(String(item.id ?? ""))
                  .children(
                    h.span
                      .attr("draggable", "true")
                      .prop("ondragstart", (e: DomEvent<HTMLSpanElement, globalThis.DragEvent>) => {
                        e.dataTransfer?.setData("text/plain", String(i))
                        drag(i)
                      })
                      .prop("ondragend", () => {
                        over(undefined)
                        drag(undefined)
                      })
                      .children(GripVertical(h)),
                    h.button
                      .attr("type", "button")
                      .class("ghost")
                      .on(
                        "click",
                        handle(() => focus(i)),
                      )
                      .children(String(i + 1), ". ", tileTitle(item)),
                    h.span
                      .class("dashboard-resize")
                      .attr("title", "Resize tile")
                      .prop("onpointerdown", (e: DomEvent<HTMLSpanElement, globalThis.PointerEvent>) =>
                        e.currentTarget.setPointerCapture(e.pointerId),
                      )
                      .prop("onpointermove", (e: DomEvent<HTMLSpanElement, globalThis.PointerEvent>) =>
                        resize(e, i),
                      ),
                  )
              }),
            ),
          ),
        ),
      )
    }
  },
)

function TileEditor(
  h: UI,
  {
    value,
    change,
    index,
    admin,
    catalog,
  }: {
    value: Dashboard
    change: (tiles: Tile[]) => void
    index: number
    admin: boolean
    catalog?: StudioProps["catalog"]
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
  return h.details
    .attr("open", tiles.length === 1 || undefined ? "" : undefined)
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
            .on(
              "click",
              handle(() => change(move(tiles, index, index - 1))),
            )
            .children(ArrowUp(h)),
          h.button
            .attr("type", "button")
            .class("icon")
            .disabled(index === tiles.length - 1)
            .attr("aria-label", "Move report " + position + " down")
            .on(
              "click",
              handle(() => change(move(tiles, index, index + 1))),
            )
            .children(ArrowDown(h)),
          (admin || !isReport(item)) &&
            h.button
              .attr("type", "button")
              .disabled(tiles.length >= 100)
              .on(
                "click",
                handle(() =>
                  change([...tiles.slice(0, index + 1), { ...item, id: newId() }, ...tiles.slice(index + 1)]),
                ),
              )
              .children(Copy(h), "Duplicate tile"),
          h.button
            .attr("type", "button")
            .class("icon")
            .attr("aria-label", "Remove report " + position)
            .on(
              "click",
              handle(() => change(tiles.filter((_, i) => i !== index))),
            )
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
              .on(
                "input",
                handle((e) => set({ title: e.value || undefined })),
              ),
          ),
          !!groups.length &&
            h.label(
              value.view === "tabs" ? "Tab" : "Section",
              h.select
                .value(item.group ?? "")
                .on(
                  "change",
                  handle((e) => set({ group: e.value || undefined })),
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
                .on(
                  "change",
                  handle((e) => set({ [key]: Number(e.value) || undefined })),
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
                  .on(
                    "input",
                    handle((e) => set({ text: e.value })),
                  )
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
                  .on(
                    "input",
                    handle((e) => set({ url: e.value })),
                  ),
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
                        .on(
                          "change",
                          handle((e) => {
                            const next = tileFor(queries.find((q) => ref(q) === e.value)!)
                            replace({
                              ...next,
                              id: item.id,
                              group: item.group,
                              width: item.width,
                              height: item.height,
                              title: item.title === query?.title ? undefined : item.title,
                              environment: item.environment,
                            })
                          }),
                        )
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
                              .on(
                                "change",
                                handle((e) => {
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
                                  set({ bindings, values })
                                }),
                              )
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
                              .on(
                                "input",
                                handle((e) => set({ ignoreFilters: e.checked })),
                              ),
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

export const DashboardEditor = screen(
  "DashboardEditor",
  ({
    catalog,
    draft,
  }: StudioProps & {
    draft: BoardDraft
    owner?: boolean
    close: () => void
    saved: (name: string) => void
  }) => {
    const board = draft.board
    const data = initialDraft(draft, catalog.queries)
    const tags = data.tags?.join(", ") ?? ""
    const remote = new Map<string, StudioProps["catalog"]>()
    const env = data.tiles.find((t) => t.environment)?.environment ?? ""
    return { board, data, tags, remote, env }
  },
  (ui, { session, catalog, draft, close, saved, owner = false }) => {
    const admin = catalog.admin
    const { tile, copy } = draft
    const [board, choose] = ui.bind("board")
    const [data, setData] = ui.bind("data")
    const [tags, setTags] = ui.bind("tags")
    const [remote, setRemote] = ui.bind("remote")
    const [env, setEnv] = ui.bind("env")
    const remoteAction = ui.action()
    const other = remote.get(env)
    const { name, title, tiles, view = "sections", groups = [], annotations = [], variables = [] } = data
    const { busy, error, run } = ui.action("publish")
    const set = (next: Partial<Dashboard>) => setData({ ...data, ...next })
    const focus = (id?: string) =>
      requestAnimationFrame(() => {
        const node = document.getElementById("tile-" + id) as HTMLDetailsElement | null
        if (node) {
          node.open = true
          node.scrollIntoView({ block: "center" })
          node.querySelector("summary")?.focus({ preventScroll: true })
        }
      })
    const add = (next: Tile) => {
      set({ tiles: [...tiles, next] })
      focus(next.id)
    }
    return (h) => {
      return Modal(h, {
        title: tile
          ? "Add to dashboard"
          : board
            ? "Edit dashboard"
            : copy
              ? "Copy dashboard"
              : "New dashboard",
        wide: true,
        close: () => !busy && close(),
        children: h.form
          .class("dashboard-editor")
          .prop("onsubmit", (e: DomEvent<HTMLFormElement, globalThis.SubmitEvent>) => {
            e.preventDefault()
            run(
              Effect.gen(function* () {
                const dashboard = admin
                  ? {
                      ...data,
                      tags: [
                        ...new Set(
                          tags
                            .split(",")
                            .map((tag) => tag.trim())
                            .filter(Boolean),
                        ),
                      ],
                    }
                  : data
                yield* post(session, { op: "dashboard", expected: board?.version ?? 0, dashboard })
                saved(name)
              }),
            )
          })
          .children(
            h.div.class("stack modal-body").children(
              tile &&
                h.label(
                  "Destination",
                  h.select
                    .value(board?.name ?? "")
                    .on(
                      "change",
                      handle((e) => {
                        const target = catalog.dashboards.find((d) => d.name === e.value)
                        choose(target)
                        setData(initialDraft({ board: target, tile }, catalog.queries))
                        setTags(target?.tags?.join(", ") ?? "")
                      }),
                    )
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
                    .on(
                      "input",
                      handle((e) =>
                        set({
                          title: e.value,
                          name: !board && name === identifier(title) ? identifier(e.value) : name,
                        }),
                      ),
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
                  .on(
                    "input",
                    handle((e) => set({ description: e.value || undefined })),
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
                          .on(
                            "input",
                            handle((e) => set({ folder: e.value || undefined })),
                          ),
                      ),
                      h.label(
                        "Tags",
                        h.input
                          .value(tags)
                          .attr("placeholder", "Comma separated")
                          .on(
                            "input",
                            handle((e) => setTags(e.value)),
                          ),
                      ),
                      h.label(
                        "Access",
                        h.select
                          .value(data.access ?? "team")
                          .on(
                            "change",
                            handle((e) => set({ access: e.value as Dashboard["access"] })),
                          )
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
                          .on(
                            "input",
                            handle((e) => set({ pinned: e.checked })),
                          ),
                        "Pin dashboard",
                      ),
                      h.label.class("dashboard-check").children(
                        h.input
                          .attr("type", "checkbox")
                          .checked(!!data.template)
                          .on(
                            "input",
                            handle((e) => set({ template: e.checked })),
                          ),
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
                        set({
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
                      .on(
                        "change",
                        handle((e) => set({ view: e.value as Dashboard["view"] })),
                      )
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
                            .on(
                              "input",
                              handle((e) =>
                                set({
                                  groups: groups.map((s, j) => (j === i ? { ...g, title: e.value } : s)),
                                }),
                              ),
                            ),
                        ),
                        view === "sections" &&
                          h.label.class("dashboard-check").children(
                            h.input
                              .attr("type", "checkbox")
                              .checked(!!g.collapsed)
                              .on(
                                "input",
                                handle((e) =>
                                  set({
                                    groups: groups.map((s, j) =>
                                      j === i ? { ...g, collapsed: e.checked } : s,
                                    ),
                                  }),
                                ),
                              ),
                            "Start closed",
                          ),
                        h.button
                          .attr("type", "button")
                          .class("icon")
                          .disabled(!i)
                          .attr("aria-label", "Move group up")
                          .on(
                            "click",
                            handle(() => set({ groups: move(groups, i, i - 1) })),
                          )
                          .children(ArrowUp(h)),
                        h.button
                          .attr("type", "button")
                          .class("icon")
                          .attr("aria-label", "Remove group")
                          .on(
                            "click",
                            handle(() =>
                              set({
                                groups: groups.filter((_, j) => j !== i),
                                tiles: tiles.map((t) => (t.group === g.id ? { ...t, group: undefined } : t)),
                              }),
                            ),
                          )
                          .children(X(h)),
                      ),
                  ),
                  h.button
                    .attr("type", "button")
                    .class("start")
                    .disabled(groups.length >= 50)
                    .on(
                      "click",
                      handle(() => set({ groups: [...groups, { id: newId(), title: "" }] })),
                    )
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
                            .on(
                              "input",
                              handle((e) =>
                                set({
                                  annotations: annotations.map((a, j) =>
                                    i === j ? { ...a, date: e.value } : a,
                                  ),
                                }),
                              ),
                            ),
                        ),
                        h.label.class("grow").children(
                          "Annotation",
                          h.input
                            .attr("required", "")
                            .attr("maxlength", "1000")
                            .value(entry.text)
                            .on(
                              "input",
                              handle((e) =>
                                set({
                                  annotations: annotations.map((a, j) =>
                                    i === j ? { ...a, text: e.value } : a,
                                  ),
                                }),
                              ),
                            ),
                        ),
                        h.button
                          .attr("type", "button")
                          .class("icon")
                          .attr("aria-label", "Remove annotation")
                          .on(
                            "click",
                            handle(() => set({ annotations: annotations.filter((_, j) => i !== j) })),
                          )
                          .children(X(h)),
                      ),
                  ),
                  h.button
                    .attr("type", "button")
                    .class("start")
                    .disabled(annotations.length >= 100)
                    .on(
                      "click",
                      handle(() =>
                        set({
                          annotations: [
                            ...annotations,
                            { date: new Date().toISOString().slice(0, 10), text: "" },
                          ],
                        }),
                      ),
                    )
                    .children(Plus(h), "Add annotation"),
                ),
              ),
              h.div.class("between").children(h.h3("Tiles"), h.small(String(tiles.length), " of 100")),
              tiles.length > 1 &&
                LayoutPreview(h, {
                  value: data,
                  change: (tiles) => set({ tiles }),
                  focus: (i) => focus(tiles[i].id),
                }),
              tiles.map((item, i) =>
                TileEditor(h, {
                  value: data,
                  change: (tiles) => set({ tiles }),
                  index: i,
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
                      .on(
                        "click",
                        handle(() => add(tileFor(catalog.queries[0]))),
                      )
                      .children(Plus(h), "Add report"),
                  h.button
                    .attr("type", "button")
                    .on(
                      "click",
                      handle(() => add(widget("text"))),
                    )
                    .children(Text(h), "Add note"),
                  h.button
                    .attr("type", "button")
                    .on(
                      "click",
                      handle(() => add(widget("image"))),
                    )
                    .children(Image(h), "Add image"),
                  admin &&
                    h.button
                      .attr("type", "button")
                      .on(
                        "click",
                        handle(() => add(widget("experiments"))),
                      )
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
                          .on(
                            "input",
                            handle((e) => setEnv(e.value)),
                          ),
                      ),
                      h.button
                        .attr("type", "button")
                        .disabled(
                          env === session.env || remoteAction.busy || !/^[a-z][a-z0-9-]{0,47}$/.test(env),
                        )
                        .on(
                          "click",
                          handle(() =>
                            remoteAction.run(
                              Effect.gen(function* () {
                                const catalog = yield* request<StudioProps["catalog"]>(
                                  { ...session, env },
                                  "studio",
                                )
                                setRemote((previous) => new Map(previous).set(env, catalog))
                              }),
                            ),
                          ),
                        )
                        .children("Load reports"),
                    ),
                    remoteAction.error && Alert(h, { children: remoteAction.error }),
                    other &&
                      (other.queries.length
                        ? h.label(
                            "Add a report from ",
                            env,
                            h.select
                              .value("")
                              .disabled(tiles.length >= 100)
                              .on(
                                "change",
                                handle((e) => {
                                  const query = other.queries.find((q) => ref(q) === e.value)
                                  if (query) add({ ...tileFor(query), environment: env })
                                }),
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
              h.button.attr("type", "button").disabled(busy).on("click", handle(close)).children("Cancel"),
              h.button.class("primary").disabled(busy).children("Save dashboard"),
            ),
          ),
      })
    }
  },
)
