import type {
  Dashboard,
  DashboardFilters,
  DashboardVariable,
  QuerySpec,
  Tile,
  TileRequest,
  Values,
  Versioned,
} from "@waystone/core/studio"
import type { Actor } from "./governance.js"
import { chart, check, identifier, object, revision, title, validateValues, format } from "@waystone/core/studioSql"

type Board = Dashboard & Versioned & { author?: string }
type Share = { key: string; password?: string; expiresAt?: number; version: number }
export type RemoteSpecs = Record<string, QuerySpec>
const head = (name: string) => "dashboard/" + name
const history = (name: string) => "board-history/" + name + "/"
const shareKey = (name: string) => "board-share/" + name
const tokenKey = (key: string) => "board-token/" + key
export const admin = (a?: Actor) => !a || a.role === "owner" || a.role === "admin"

function string(value: unknown, max: number) {
  check(
    typeof value === "string" && value.length <= max,
    "Invalid dashboard text (maximum " + max + " characters)",
  )
  return value
}
function id(value: string) {
  check(typeof value === "string" && /^[a-zA-Z0-9_-]{1,96}$/.test(value), "Invalid dashboard item ID")
  return value
}
function list<T>(items: T[] | undefined, max: number): T[] {
  if (items === undefined) return []
  check(Array.isArray(items) && items.length <= max, "Expected a list with up to " + max + " entries")
  return items
}
function unique(items: string[]) {
  check(items.length === new Set(items).size, "Duplicate dashboard item")
}
function size(n?: number) {
  check(n === undefined || (Number.isInteger(n) && n >= 1 && n <= 12), "Use a size from 1 to 12")
  return n
}
function property(p: string) {
  check(typeof p === "string" && /^[A-Za-z0-9_$.-]{1,64}$/.test(p) && !p.includes("--"), "Invalid property")
  return p
}
function filters(f?: DashboardFilters): DashboardFilters | undefined {
  if (f === undefined) return
  check(object(f), "Invalid filters")
  const { days, asOf, interval, breakdown, cohort } = f
  if (days !== undefined) check(Number.isInteger(days) && days >= 1 && days <= 90, "Use 1–90 days")
  if (asOf !== undefined)
    check(Number.isSafeInteger(asOf) && asOf >= 0 && asOf <= 253402300799999, "Invalid end date")
  if (interval !== undefined) check(interval === "day" || interval === "week", "Invalid interval")
  if (breakdown !== undefined) property(breakdown)
  if (cohort !== undefined)
    check(
      typeof cohort === "string" && /^[a-z][a-z0-9_]{0,47}@[1-9][0-9]*$/.test(cohort),
      "Choose a versioned cohort",
    )
  const fields =
    f.filters &&
    list(f.filters, 5).map((p) => ({ property: property(p.property), value: string(p.value, 160) }))
  return JSON.parse(JSON.stringify({ days, asOf, interval, breakdown, cohort, filters: fields }))
}
function variable(v: DashboardVariable): DashboardVariable {
  identifier(v.key)
  title(v.label)
  check(["text", "boolean", "number"].includes(v.type), "Choose a variable type")
  const validate = (value: unknown) => validateValues({ [v.key]: v.type }, { [v.key]: value } as Values)
  validate(v.default)
  const options = list(v.options, 100).map((o) => {
    title(o.label)
    validate(o.value)
    if (o.values !== undefined) {
      check(object(o.values) && Object.keys(o.values).length <= 16, "Invalid variable mapping")
      for (const [k, value] of Object.entries(o.values)) {
        identifier(k)
        check(
          typeof value === "string" || typeof value === "boolean" || Number.isFinite(value),
          "Invalid parameter mapping",
        )
      }
    }
    return { label: o.label, value: o.value, values: o.values }
  })
  unique(options.map((o) => String(o.value)))
  check(!options.length || options.some((o) => o.value === v.default), "Choose an available default")
  return {
    key: v.key,
    label: v.label,
    type: v.type,
    default: v.default,
    options: options.length ? options : undefined,
  }
}
function resolve(board: Dashboard, tile: Tile, choices: Values, isAdmin: boolean) {
  check(object(choices), "Provide variable values")
  const variables = board.variables ?? []
  for (const [key, value] of Object.entries(choices)) {
    const v = variables.find((x) => x.key === key)
    check(v && (isAdmin || v.options?.length), "Variable unavailable", 403)
    validateValues({ [key]: v.type }, { [key]: value })
    check(!v.options?.length || v.options.some((o) => o.value === value), "Choose an available option")
  }
  const values = { ...tile.values }
  for (const [param, key] of Object.entries(tile.bindings ?? {})) {
    identifier(param)
    const v = variables.find((x) => x.key === key)
    check(v && Object.hasOwn(values, param), "Check the dashboard variable bindings")
    const value = choices[key] ?? v.default
    check(value !== null, "Set a default")
    const option = v.options?.find((o) => o.value === value)
    values[param] = option?.values?.[param] ?? value
  }
  return values
}
export function controls(
  board: Dashboard,
  tile: Tile,
  t: Pick<TileRequest, "filters" | "variables">,
  actor?: Actor,
) {
  const overrides = filters(t.filters)
  if (!admin(actor))
    check(
      overrides?.filters === undefined && !overrides?.cohort && !overrides?.breakdown,
      "Only administrators may change property and cohort filters",
      403,
    )
  const effective: DashboardFilters = {
    ...(tile.ignoreFilters ? {} : { ...board.filters, ...overrides }),
    ...tile.filters,
  }
  return { values: resolve(board, tile, t.variables ?? {}, admin(actor)), effective }
}

function permitted(board: Dashboard, a?: Actor) {
  if (board.tiles.some((t) => t.environment)) return a?.role === "owner"
  return (
    admin(a) ||
    (!board.archived &&
      (board.access !== "private" || board.viewers?.includes(a!.id) || board.editors?.includes(a!.id)))
  )
}
function visible(board: Board, editor: boolean, external = false): Board {
  const { name, title, description, version, createdAt, view, groups, annotations, tiles } = board
  return {
    name,
    title,
    description,
    version,
    createdAt,
    view,
    groups,
    annotations,
    ...(external
      ? {}
      : {
          canEdit: editor,
          folder: board.folder,
          pinned: board.pinned,
          tags: board.tags,
          variables: board.variables
            ?.filter((v) => v.options?.length)
            .map((v) => ({ ...v, options: v.options?.map(({ label, value }) => ({ label, value })) })),
        }),
    tiles: tiles.map(
      ({ id, kind, group, text, url, width, height, title, chart, format, name, version }) => ({
        id,
        kind,
        group,
        text,
        url,
        width,
        height,
        title,
        chart,
        format,
        name: external ? "" : name,
        version,
        values: {},
      }),
    ),
  }
}
function normalize(b: Board): Board {
  return { ...b, tiles: b.tiles.map((t, i) => ({ ...t, id: t.id ?? "legacy-" + i })) }
}

export class DashboardStore {
  constructor(
    private kv: SyncKvStorage,
    private query: (name: string, v: number) => QuerySpec,
  ) {}
  list(actor?: Actor) {
    return Array.from(this.kv.list<Board>({ prefix: "dashboard/" }), (entry) => entry[1])
      .filter((b) => permitted(b, actor))
      .map((b) => {
        const board = normalize(b)
        const share = this.kv.get<Share>(shareKey(b.name))
        return admin(actor)
          ? { ...board, canEdit: true, shared: !!share && (!share.expiresAt || share.expiresAt > Date.now()) }
          : visible(board, !!board.editors?.includes(actor!.id))
      })
  }
  read(name: string, actor?: Actor, version?: number) {
    identifier(name)
    const board = this.kv.get<Board>(head(name))
    check(board && permitted(board, actor), "Dashboard unavailable", 404)
    if (version !== undefined)
      check(version === board.version, "Dashboard changed. Reload to see the current revision.", 409)
    return normalize(board)
  }
  history(name: string, actor?: Actor) {
    const b = this.read(name, actor)
    const past = Array.from(this.kv.list<Board>({ prefix: history(name) }), (entry) => entry[1])
      .filter((item) => permitted(item, actor))
      .map(normalize)
    return { versions: [b, ...past.sort((a, b) => b.version - a.version)] }
  }
  private revoke(name: string) {
    const old = this.kv.get<Share>(shareKey(name))
    if (old) this.kv.delete(tokenKey(old.key))
    this.kv.delete(shareKey(name))
  }
  share(name: string, expected: number, actor?: Actor, link?: Omit<Share, "version">) {
    revision(expected)
    const board = this.read(name, actor, expected)
    this.revoke(name)
    if (link) {
      check(!board.archived && !board.tiles.some((t) => t.environment), "This board cannot be shared")
      check(
        link.expiresAt === undefined || (Number.isSafeInteger(link.expiresAt) && link.expiresAt > Date.now()),
        "Choose a future expiry",
      )
      this.kv.put(shareKey(name), { ...link, version: expected })
      this.kv.put(tokenKey(link.key), name)
    }
    return { ok: true }
  }
  shared(key: string, password?: string) {
    const name = this.kv.get<string>(tokenKey(key))
    const link = name && this.kv.get<Share>(shareKey(name))
    check(
      name && link && link.key === key && (!link.expiresAt || link.expiresAt > Date.now()),
      "Link unavailable",
      404,
    )
    if (link.password) {
      if (password) {
        const attemptKey = "board-attempts/" + name
        const window = Math.floor(Date.now() / 60000)
        const previous = this.kv.get<{ window: number; count: number }>(attemptKey)
        const count = previous?.window === window ? previous.count + 1 : 1
        check(count <= 8, "Try again in a minute", 429)
        if (link.password === password) return this.read(name, undefined, link.version)
        this.kv.put(attemptKey, { window, count })
      }
      check(false, "Password required", 401)
    }
    return this.read(name, undefined, link.version)
  }
  publicView(b: Board) {
    return visible(b, false, true)
  }
  restore(name: string, expected: number, version: number | undefined, actor?: Actor) {
    revision(expected)
    const current = this.read(name, actor, expected)
    if (version === undefined) return this.commit({ ...current, archived: true }, current, actor)
    revision(version)
    const old = this.kv.get<Board>(history(name) + version)
    check(old && permitted(old, actor), "Revision unavailable", 404)
    // Restoring a layout must never restore a revoked grant.
    return this.commit(
      {
        ...normalize(old),
        access: current.access,
        editors: current.editors,
        viewers: current.viewers,
        archived: false,
      },
      current,
      actor,
    )
  }
  private commit(board: Dashboard, current: Board | undefined, actor?: Actor) {
    const version = (current?.version ?? 0) + 1
    if (current) this.kv.put(history(board.name) + current.version, current)
    this.revoke(board.name)
    this.kv.put(head(board.name), { ...board, createdAt: Date.now(), author: actor?.name, version })
    return { ok: true, version }
  }
  save(d: Dashboard, expected: number, actor?: Actor, remote: RemoteSpecs = {}) {
    const { board, current } = this.prepare(d, expected, actor, remote)
    return this.commit(board, current, actor)
  }
  prepare(d: Dashboard, expected: number, actor?: Actor, remote: RemoteSpecs = {}) {
    check(object(d), "Provide a dashboard")
    identifier(d.name)
    const stored = this.kv.get<Board>(head(d.name))
    const current = stored && normalize(stored)
    const full = admin(actor)
    check(
      (!current || permitted(current, actor)) && (full || current?.editors?.includes(actor!.id)),
      "Dashboard edit not permitted",
      403,
    )
    check(
      (current?.version ?? 0) === expected && !current?.archived,
      "Definition changed. Reload and retry.",
      409,
    )
    const policy = full ? d : current!
    title(d.title)
    const groups = list(d.groups, 50).map((g) => {
      title(g.title)
      return { id: id(g.id), title: g.title, collapsed: g.collapsed === true }
    })
    unique(groups.map((g) => g.id))
    const annotations = list(d.annotations, 100).map((a) => {
      check(
        /^\d{4}-\d\d-\d\d$/.test(a.date) && new Date(a.date).toISOString().slice(0, 10) === a.date,
        "Invalid annotation date",
      )
      return { date: a.date, text: string(a.text, 1000) }
    })
    const board: Dashboard = {
      name: d.name,
      title: d.title,
      description: string(d.description ?? "", 4096),
      pinned: policy.pinned === true,
      template: policy.template === true,
      folder: string(policy.folder ?? "", 100),
      tags: list(policy.tags, 25).map((t) => string(t, 64)),
      view: d.view === "tabs" ? "tabs" : "sections",
      groups,
      annotations,
      filters: filters(policy.filters),
      variables: list(policy.variables, 16).map(variable),
      access: policy.access ?? "team",
      viewers: list(policy.viewers, 500).map(id),
      editors: list(policy.editors, 500).map(id),
      tiles: [],
    }
    check(board.access === "team" || board.access === "private", "Choose team or private access")
    unique(board.variables!.map((v) => v.key))
    board.tiles = list(d.tiles, 100).map((t): Tile => {
      check(object(t), "Provide a tile")
      const base = {
        id: id(t.id ?? crypto.randomUUID()),
        group: t.group || undefined,
        width: size(t.width),
        height: size(t.height),
        title: t.title ? string(t.title, 100) : undefined,
      }
      check(!base.group || groups.some((g) => g.id === base.group), "Unknown section")
      const empty = { ...base, chart: "table" as const, name: "", version: 0, values: {} }
      if (t.kind === "text") return { ...empty, kind: "text", text: string(t.text ?? "", 16000) }
      if (t.kind === "image") {
        const url = new URL(string(t.url, 2048))
        check(url.protocol === "https:" && !url.username && !url.password, "Use an HTTPS image URL")
        return { ...empty, kind: "image", url: url.href, text: string(t.text ?? "", 500) }
      }
      const input = full ? t : current!.tiles.find((a) => a.id === base.id)
      check(
        input && (!input.kind || input.kind === "query" || input.kind === "experiments"),
        "Adding reports requires an administrator",
        403,
      )
      const reporting = { ignoreFilters: input.ignoreFilters === true, filters: filters(input.filters) }
      if (input.kind === "experiments") return { ...empty, ...reporting, kind: "experiments" }
      const { name, version, values, environment, bindings } = input
      identifier(name)
      revision(version)
      if (environment)
        check(
          actor?.role === "owner" &&
            typeof environment === "string" &&
            /^[a-z][a-z0-9-]{0,47}$/.test(environment),
          "Only owners may use another environment",
          403,
        )
      const q = environment ? remote[environment + "/" + name + "@" + version] : this.query(name, version)
      check(q, "Remote query unavailable", 404)
      chart(t.chart)
      format(t.format)
      validateValues(q.params, values)
      check(!bindings || object(bindings), "Invalid bindings")
      const tile: Tile = {
        ...base,
        ...reporting,
        kind: "query",
        name,
        version,
        values,
        bindings,
        chart: t.chart,
        format: t.format ?? q.format,
        title: base.title || q.title,
        environment: environment || undefined,
      }
      validateValues(q.params, resolve(board, tile, {}, true))
      for (const v of board.variables!)
        for (const o of v.options ?? [])
          if (Object.values(bindings ?? {}).includes(v.key))
            validateValues(q.params, resolve(board, tile, { [v.key]: o.value }, true))
      return tile
    })
    unique(board.tiles.map((t) => t.id!))
    return { board, current }
  }
}
