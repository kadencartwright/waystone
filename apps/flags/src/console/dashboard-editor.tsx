import { screen } from "./screen"
import type { PointerEvent } from "./jsx-runtime"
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
    return (
      <div className="dashboard-plan">
        <small>
          Drag a tile to move it. Pull the lower corner to resize. Select a title to edit its settings.
        </small>
        {groupTiles(value, "").map((group) => (
          <div key={group.id}>
            {group.id && <h3>{group.title}</h3>}
            <div className="dashboard-map">
              {group.indices.map((i) => {
                const item = value.tiles[i]
                return (
                  <div
                    className="inline"
                    key={item.id}
                    data-drop={target === i}
                    style={{
                      gridColumn: "span " + (item.width ?? (group.indices.length === 1 ? 12 : 6)),
                      gridRow: "span " + (item.height ?? 2),
                    }}
                    onDragOver={(e) => {
                      if (source !== undefined) {
                        e.preventDefault()
                        over(i)
                      }
                    }}
                    onDrop={(e) => {
                      e.preventDefault()
                      if (source === undefined) return
                      const next = move(value.tiles, source, i)
                      next[i] = { ...next[i], group: group.id || undefined }
                      change(next)
                      over(undefined)
                      drag(undefined)
                    }}
                  >
                    <span
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData("text/plain", String(i))
                        drag(i)
                      }}
                      onDragEnd={() => {
                        over(undefined)
                        drag(undefined)
                      }}
                    >
                      <GripVertical />
                    </span>
                    <button type="button" className="ghost" onClick={() => focus(i)}>
                      {i + 1}. {tileTitle(item)}
                    </button>
                    <span
                      className="dashboard-resize"
                      title="Resize tile"
                      onPointerDown={(e) => e.currentTarget.setPointerCapture(e.pointerId)}
                      onPointerMove={(e) => resize(e, i)}
                    />
                  </div>
                )
              })}
            </div>
          </div>
        ))}
      </div>
    )
  },
)

function TileEditor({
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
}) {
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
  return (
    <details open={tiles.length === 1 || undefined} className="dashboard-edit-card" id={"tile-" + item.id}>
      <summary>
        <strong>
          {label} {position}
        </strong>
        <span className="grow">{tileTitle(item)}</span>
        <small>
          {item.width ?? "Auto"} × {item.height ?? "Auto"}
        </small>
      </summary>
      <div className="stack">
        <div className="inline studio-wrap">
          <button
            type="button"
            className="icon"
            disabled={index === 0}
            aria-label={"Move report " + position + " up"}
            onClick={() => change(move(tiles, index, index - 1))}
          >
            <ArrowUp />
          </button>
          <button
            type="button"
            className="icon"
            disabled={index === tiles.length - 1}
            aria-label={"Move report " + position + " down"}
            onClick={() => change(move(tiles, index, index + 1))}
          >
            <ArrowDown />
          </button>
          {(admin || !isReport(item)) && (
            <button
              type="button"
              disabled={tiles.length >= 100}
              onClick={() =>
                change([...tiles.slice(0, index + 1), { ...item, id: newId() }, ...tiles.slice(index + 1)])
              }
            >
              <Copy />
              Duplicate tile
            </button>
          )}
          <button
            type="button"
            className="icon"
            aria-label={"Remove report " + position}
            onClick={() => change(tiles.filter((_, i) => i !== index))}
          >
            <X />
          </button>
        </div>
        <div className="studio-fields">
          <label>
            {label} title
            <input
              value={item.title ?? ""}
              maxLength={100}
              required={item.kind === "image"}
              placeholder={item.kind === "image" ? "Image description" : "Optional"}
              onChange={(e) => set({ title: e.target.value || undefined })}
            />
          </label>
          {!!groups.length && (
            <label>
              {value.view === "tabs" ? "Tab" : "Section"}
              <select value={item.group ?? ""} onChange={(e) => set({ group: e.target.value || undefined })}>
                <option value="">Overview</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.title}
                  </option>
                ))}
              </select>
            </label>
          )}
          {(["width", "height"] as const).map((key) => (
            <label key={key}>
              {key === "width" ? "Width (columns)" : "Height (units)"}
              <select
                value={item[key] ?? ""}
                onChange={(e) => set({ [key]: Number(e.target.value) || undefined })}
              >
                <option value="">Auto</option>
                {Array.from({ length: 12 }, (_, i) => (
                  <option key={i}>{i + 1}</option>
                ))}
              </select>
            </label>
          ))}
        </div>
        {item.kind === "text" ? (
          <>
            <label>
              Markdown
              <textarea
                rows={4}
                maxLength={16000}
                required
                value={item.text ?? ""}
                onChange={(e) => set({ text: e.target.value })}
                placeholder="# Heading, **bold**, *italic*, [link](https://…), lists, --- divider and inline code"
              />
            </label>
            <DashboardNote text={item.text || ""} />
          </>
        ) : item.kind === "image" ? (
          <label>
            Image URL
            <input
              type="url"
              required
              maxLength={2048}
              pattern="https://.+"
              placeholder="https://…"
              value={item.url ?? ""}
              onChange={(e) => set({ url: e.target.value })}
            />
          </label>
        ) : (
          <>
            <div className="studio-fields">
              {exposed && (
                <label>
                  Saved query{item.environment && " · " + item.environment}
                  <select
                    required
                    value={ref(item)}
                    onChange={(e) => {
                      const next = tileFor(queries.find((q) => ref(q) === e.target.value)!)
                      replace({
                        ...next,
                        id: item.id,
                        group: item.group,
                        width: item.width,
                        height: item.height,
                        title: item.title === query?.title ? undefined : item.title,
                        environment: item.environment,
                      })
                    }}
                  >
                    {!query && <option value={ref(item)}>{ref(item)}</option>}
                    {queries.map((q) => (
                      <option key={ref(q)} value={ref(q)}>
                        {q.title} · {ref(q)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {item.kind !== "experiments" && (
                <>
                  <ChartType value={item.chart} change={(chart) => set({ chart })} />
                  <FormatType value={item.format} change={(format) => set({ format })} />
                </>
              )}
            </div>
            {exposed && item.environment && !catalog && (
              <small>
                Load reports from {item.environment} under Other environments to change this query or its
                parameters.
              </small>
            )}
            {exposed && query && (
              <>
                <ParameterValues
                  params={Object.fromEntries(
                    Object.entries(query.params).filter(([key]) => !item.bindings?.[key]),
                  )}
                  values={item.values}
                  change={(values) => set({ values })}
                />
                {!!value.variables?.length && (
                  <div className="studio-fields">
                    {Object.keys(query.params).map((key) => (
                      <label key={key}>
                        Bind :{key}
                        <select
                          value={item.bindings?.[key] ?? ""}
                          onChange={(e) => {
                            const bindings = { ...item.bindings }
                            const values = { ...item.values }
                            if (e.target.value) {
                              bindings[key] = e.target.value
                              const control = value.variables!.find((v) => v.key === e.target.value)!
                              const defaultValue =
                                control.options?.find((o) => o.value === control.default)?.values?.[key] ??
                                control.default
                              if (defaultValue !== null) values[key] = defaultValue
                            } else delete bindings[key]
                            set({ bindings, values })
                          }}
                        >
                          <option value="">Fixed value</option>
                          {value.variables!.map((variable, i) => (
                            <option key={i} value={variable.key}>
                              {variable.label}
                            </option>
                          ))}
                        </select>
                      </label>
                    ))}
                  </div>
                )}
                {query.insight && (
                  <details>
                    <summary>Report filters</summary>
                    <div className="stack">
                      <label className="dashboard-check">
                        <input
                          type="checkbox"
                          checked={!!item.ignoreFilters}
                          onChange={(e) => set({ ignoreFilters: e.target.checked })}
                        />
                        Ignore dashboard filters
                      </label>
                      <FilterFields
                        value={item.filters ?? {}}
                        change={(filters) => set({ filters })}
                        admin
                        cohorts={catalog?.cohorts}
                      />
                    </div>
                  </details>
                )}
              </>
            )}
          </>
        )}
      </div>
    </details>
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
    return (
      <Modal
        title={
          tile ? "Add to dashboard" : board ? "Edit dashboard" : copy ? "Copy dashboard" : "New dashboard"
        }
        wide
        close={() => !busy && close()}
      >
        <form
          className="dashboard-editor"
          onSubmit={(e) => {
            e.preventDefault()
            void run(async () => {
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
              await post(session, { op: "dashboard", expected: board?.version ?? 0, dashboard })
              saved(name)
            })
          }}
        >
          <div className="stack modal-body">
            {tile && (
              <label>
                Destination
                <select
                  value={board?.name ?? ""}
                  onChange={(e) => {
                    const target = catalog.dashboards.find((d) => d.name === e.target.value)
                    choose(target)
                    setData(initialDraft({ board: target, tile }, catalog.queries))
                    setTags(target?.tags?.join(", ") ?? "")
                  }}
                >
                  <option value="">Create a dashboard</option>
                  {catalog.dashboards
                    .filter((d) => !d.archived)
                    .map((d) => (
                      <option key={d.name} value={d.name} disabled={d.tiles.length >= 100}>
                        {d.title}
                      </option>
                    ))}
                </select>
              </label>
            )}
            {board?.shared && (
              <Alert>Saving a new revision revokes the current external link and embed.</Alert>
            )}
            {copy && <p>This copy starts private. Changes to the original dashboard won’t affect it.</p>}
            <div className="columns">
              <label>
                Dashboard title
                <input
                  required
                  maxLength={100}
                  value={title}
                  onChange={(e) =>
                    set({
                      title: e.target.value,
                      name: !board && name === identifier(title) ? identifier(e.target.value) : name,
                    })
                  }
                />
              </label>
              <Identifier
                label="Dashboard key"
                value={name}
                change={(name) => set({ name })}
                locked={!!board}
              />
            </div>
            <label>
              Description
              <input
                maxLength={4096}
                value={data.description ?? ""}
                onChange={(e) => set({ description: e.target.value || undefined })}
              />
            </label>
            {admin && (
              <details>
                <summary>Organization and access</summary>
                <div className="stack">
                  <div className="studio-fields">
                    <label>
                      Folder
                      <input
                        maxLength={100}
                        value={data.folder ?? ""}
                        onChange={(e) => set({ folder: e.target.value || undefined })}
                      />
                    </label>
                    <label>
                      Tags
                      <input
                        value={tags}
                        placeholder="Comma separated"
                        onChange={(e) => setTags(e.target.value)}
                      />
                    </label>
                    <label>
                      Access
                      <select
                        value={data.access ?? "team"}
                        onChange={(e) => set({ access: e.target.value as Dashboard["access"] })}
                      >
                        <option value="team">Anyone on the team</option>
                        <option value="private">Admins and invited members</option>
                      </select>
                    </label>
                  </div>
                  <div className="inline studio-wrap">
                    <label className="dashboard-check">
                      <input
                        type="checkbox"
                        checked={!!data.pinned}
                        onChange={(e) => set({ pinned: e.target.checked })}
                      />
                      Pin dashboard
                    </label>
                    <label className="dashboard-check">
                      <input
                        type="checkbox"
                        checked={!!data.template}
                        onChange={(e) => set({ template: e.target.checked })}
                      />
                      Offer as template
                    </label>
                  </div>
                </div>
              </details>
            )}
            {!!admin && (
              <details>
                <summary>Default filters and controls</summary>
                <div className="stack">
                  <FilterFields
                    admin
                    cohorts={catalog.cohorts}
                    value={data.filters ?? {}}
                    change={(filters) => set({ filters })}
                  />
                  <VariableFields
                    variables={variables}
                    change={(next, rename) => {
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
                    }}
                  />
                </div>
              </details>
            )}
            <details>
              <summary>Sections, tabs and annotations</summary>
              <div className="stack">
                <label>
                  Layout
                  <select value={view} onChange={(e) => set({ view: e.target.value as Dashboard["view"] })}>
                    <option value="sections">Collapsible sections</option>
                    <option value="tabs">Tabs</option>
                  </select>
                </label>
                {groups.map((g, i) => (
                  <div key={g.id} className="inline bottom studio-wrap">
                    <label className="grow">
                      {view === "tabs" ? "Tab" : "Section"} name
                      <input
                        required
                        value={g.title}
                        onChange={(e) =>
                          set({
                            groups: groups.map((s, j) => (j === i ? { ...g, title: e.target.value } : s)),
                          })
                        }
                      />
                    </label>
                    {view === "sections" && (
                      <label className="dashboard-check">
                        <input
                          type="checkbox"
                          checked={!!g.collapsed}
                          onChange={(e) =>
                            set({
                              groups: groups.map((s, j) =>
                                j === i ? { ...g, collapsed: e.target.checked } : s,
                              ),
                            })
                          }
                        />
                        Start closed
                      </label>
                    )}
                    <button
                      type="button"
                      className="icon"
                      disabled={!i}
                      aria-label="Move group up"
                      onClick={() => set({ groups: move(groups, i, i - 1) })}
                    >
                      <ArrowUp />
                    </button>
                    <button
                      type="button"
                      className="icon"
                      aria-label="Remove group"
                      onClick={() =>
                        set({
                          groups: groups.filter((_, j) => j !== i),
                          tiles: tiles.map((t) => (t.group === g.id ? { ...t, group: undefined } : t)),
                        })
                      }
                    >
                      <X />
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  className="start"
                  disabled={groups.length >= 50}
                  onClick={() => set({ groups: [...groups, { id: newId(), title: "" }] })}
                >
                  <Plus />
                  {view === "tabs" ? "Add tab" : "Add section"}
                </button>
                {!!groups.length && (
                  <small>Assign tiles to each group in tile settings. Empty groups stay hidden.</small>
                )}
                {annotations.map((entry, i) => (
                  <div className="inline bottom studio-wrap" key={i}>
                    <label>
                      Date
                      <input
                        required
                        type="date"
                        value={entry.date}
                        onChange={(e) =>
                          set({
                            annotations: annotations.map((a, j) =>
                              i === j ? { ...a, date: e.target.value } : a,
                            ),
                          })
                        }
                      />
                    </label>
                    <label className="grow">
                      Annotation
                      <input
                        required
                        maxLength={1000}
                        value={entry.text}
                        onChange={(e) =>
                          set({
                            annotations: annotations.map((a, j) =>
                              i === j ? { ...a, text: e.target.value } : a,
                            ),
                          })
                        }
                      />
                    </label>
                    <button
                      type="button"
                      className="icon"
                      aria-label="Remove annotation"
                      onClick={() => set({ annotations: annotations.filter((_, j) => i !== j) })}
                    >
                      <X />
                    </button>
                  </div>
                ))}
                <button
                  type="button"
                  className="start"
                  disabled={annotations.length >= 100}
                  onClick={() =>
                    set({
                      annotations: [
                        ...annotations,
                        { date: new Date().toISOString().slice(0, 10), text: "" },
                      ],
                    })
                  }
                >
                  <Plus />
                  Add annotation
                </button>
              </div>
            </details>
            <div className="between">
              <h3>Tiles</h3>
              <small>{tiles.length} of 100</small>
            </div>
            {tiles.length > 1 && (
              <LayoutPreview
                value={data}
                change={(tiles) => set({ tiles })}
                focus={(i) => focus(tiles[i].id)}
              />
            )}
            {tiles.map((item, i) => (
              <TileEditor
                key={item.id}
                value={data}
                change={(tiles) => set({ tiles })}
                index={i}
                catalog={item.environment ? remote.get(item.environment) : catalog}
                admin={admin}
              />
            ))}
            <fieldset className="inline studio-wrap" disabled={tiles.length >= 100}>
              {admin && !!catalog.queries.length && (
                <button type="button" onClick={() => add(tileFor(catalog.queries[0]))}>
                  <Plus />
                  Add report
                </button>
              )}
              <button type="button" onClick={() => add(widget("text"))}>
                <Text />
                Add note
              </button>
              <button type="button" onClick={() => add(widget("image"))}>
                <Image />
                Add image
              </button>
              {admin && (
                <button type="button" onClick={() => add(widget("experiments"))}>
                  <Plus />
                  Experiments
                </button>
              )}
            </fieldset>
            {admin && owner && (
              <details>
                <summary>Other environments</summary>
                <div className="stack">
                  <p>
                    Adding a report from another environment restricts this dashboard to owners. External
                    links and subscriptions are unavailable.
                  </p>
                  <div className="inline studio-wrap bottom">
                    <label className="grow">
                      Environment name
                      <input value={env} placeholder="staging" onChange={(e) => setEnv(e.target.value)} />
                    </label>
                    <button
                      type="button"
                      disabled={
                        env === session.env || remoteAction.busy || !/^[a-z][a-z0-9-]{0,47}$/.test(env)
                      }
                      onClick={() =>
                        remoteAction.run(async () => {
                          const catalog = await request<StudioProps["catalog"]>({ ...session, env }, "studio")
                          setRemote((previous) => new Map(previous).set(env, catalog))
                        })
                      }
                    >
                      Load reports
                    </button>
                  </div>
                  {remoteAction.error && <Alert>{remoteAction.error}</Alert>}
                  {other &&
                    (other.queries.length ? (
                      <label>
                        Add a report from {env}
                        <select
                          value=""
                          disabled={tiles.length >= 100}
                          onChange={(e) => {
                            const query = other.queries.find((q) => ref(q) === e.target.value)
                            if (query) add({ ...tileFor(query), environment: env })
                          }}
                        >
                          <option value="">Choose a report</option>
                          {other.queries.map((q) => (
                            <option key={ref(q)} value={ref(q)}>
                              {q.title} · {ref(q)}
                            </option>
                          ))}
                        </select>
                      </label>
                    ) : (
                      <small>No reports in {env}.</small>
                    ))}
                </div>
              </details>
            )}
          </div>
          <footer>
            {error && <Alert>{error}</Alert>}
            <button type="button" disabled={busy} onClick={close}>
              Cancel
            </button>
            <button className="primary" disabled={busy}>
              Save dashboard
            </button>
          </footer>
        </form>
      </Modal>
    )
  },
)
