import { group, type DomEvent, handle, BindElement } from "./view"
import { Effect } from "effect"
import { screen, validateInput } from "./screen"
import { isEventMetric } from "../core/insights"
import {
  Braces,
  ChevronRight,
  CirclePlus,
  Database,
  FlaskConical,
  Play,
  Plus,
  RotateCcw,
  Snowflake,
  SquareTerminal,
} from "./icons"
import type { Config } from "../core/types"
import type { EventRule } from "../core/measurement"
import { validateConfig } from "../core/engine"
import type { Params, QuerySpec, Result, Tile, Values } from "../core/studio"
import type { Session } from "./api"
import { Alert, Modal, pretty } from "./ui"
import {
  ChartType,
  FormatType,
  Identifier,
  Output,
  ParameterValues,
  identifier,
  namePattern,
  post,
  ref,
  type Saved,
  type StudioProps,
} from "./studio-ui"
import { InsightBuilder, newTrend, displayChange } from "./studio-insight"
import { SqlEditor } from "./sql-editor"
import { parameterNames } from "./sql-tokens"

const eventsSQL = "SELECT event AS label, count(*) AS value\nFROM events\nGROUP BY event\nORDER BY value DESC"
const baseQuery = () => ({ name: "", title: "", ttlSeconds: 300, params: {} })
export type TableSeed = { table: string; engine: "iceberg" | "local" }
function blank(visual: boolean, from?: TableSeed): QuerySpec {
  if (visual) return { ...baseQuery(), chart: "line", insight: newTrend() }
  return {
    ...baseQuery(),
    chart: "table",
    sql: from ? 'SELECT * FROM "' + from.table + '" LIMIT 100' : eventsSQL,
    ...(from?.engine === "local" ? {} : { engine: "iceberg" as const }),
  }
}

const engineLabel = (q: QuerySpec) =>
  q.engine === "iceberg" ? "Iceberg" : q.engine === "basin" ? "Approved Basin report" : "Local SQLite"

const Endpoint = screen(
  "Endpoint",
  (_: { session: Session; query: Saved; values: Values; close: () => void }) => ({ key: "", revoked: false }),
  (ui, { session, query, values, close }) => {
    const [key, show] = ui.bind("key")
    const [revoked, setRevoked] = ui.bind("revoked")
    const { run, busy, error } = ui.action()
    const body = {
      version: query.version,
      values: Object.fromEntries(
        Object.entries(query.params).map(([name, type]) => [
          name,
          values[name] ?? { boolean: false, text: "", number: 0 }[type],
        ]),
      ),
    }
    return (h) => {
      return Modal(h, {
        title: "Query endpoint",
        label: ref(query),
        close,
        wide: true,
        children: h.div.class("modal-body stack").children(
          h.p("Send this request from a trusted server. Keep the version key in a secret store."),
          h.label(
            "POST",
            h.input
              .class("mono")
              .attr("readonly", "")
              .prop("onfocus", (e: DomEvent<HTMLInputElement, globalThis.FocusEvent>) => e.target.select())
              .value(location.origin + "/v1/" + session.env + "/queries/" + query.name),
          ),
          h.label(
            "JSON body",
            h.textarea
              .attr("readonly", "")
              .attr("rows", "7")
              .value(pretty(body))
              .prop("onfocus", (e: DomEvent<HTMLTextAreaElement, globalThis.FocusEvent>) =>
                e.target.select(),
              ),
          ),
          h.small(
            "Send Content-Type application/json and an Authorization header with Bearer followed by the key.",
          ),
          error && Alert(h, { children: error }),
          revoked &&
            Alert(h, {
              success: true,
              children: "Revoked the previous key. Reveal the new key to update your app.",
            }),
          key
            ? h.label(
                "Version key",
                h.input
                  .class("mono")
                  .attr("readonly", "")
                  .value(key)
                  .prop("onfocus", (e: DomEvent<HTMLInputElement, globalThis.FocusEvent>) =>
                    e.target.select(),
                  ),
              )
            : h.button
                .class("start")
                .disabled(busy)
                .on(
                  "click",
                  handle(() =>
                    run(
                      Effect.gen(function* () {
                        show(
                          (yield* post<{ key: string }>(session, {
                            op: "key",
                            name: query.name,
                            version: query.version,
                          })).key,
                        )
                      }),
                    ),
                  ),
                )
                .children("Reveal version key"),
          h.button
            .class("danger")
            .disabled(busy || revoked)
            .on(
              "click",
              handle(() => {
                if (
                  !window.confirm(
                    "Revoke the current key for " +
                      ref(query) +
                      "? Apps using it will lose access immediately.",
                  )
                )
                  return
                run(
                  Effect.gen(function* () {
                    yield* post(session, { op: "revoke", name: query.name, version: query.version })
                    show("")
                    setRevoked(true)
                  }),
                )
              }),
            )
            .children("Revoke current key"),
        ),
      })
    }
  },
)

const Freeze = screen(
  "Freeze",
  (_: {
    session: Session
    query: Saved
    values: Values
    close: () => void
    done: (ref: string) => void
  }) => ({ key: "" }),
  (ui, { session, query, values, close, done }) => {
    const [key, setKey] = ui.bind("key")
    const { run, busy, error } = ui.action()
    return (h) => {
      return Modal(h, {
        title: "Freeze audience",
        label: ref(query),
        close: () => !busy && close(),
        children: h.form
          .class("modal-body stack")
          .prop("onsubmit", (e: DomEvent<HTMLFormElement, globalThis.SubmitEvent>) => {
            e.preventDefault()
            run(
              Effect.gen(function* () {
                const result = yield* post<{ ref: string }>(session, {
                  op: "freeze",
                  name: query.name,
                  version: query.version,
                  key,
                  values,
                })
                done(result.ref)
              }),
            )
          })
          .children(
            h.p(
              "Run this version with the current parameters and save its user IDs as a fixed audience. Future results won’t change membership.",
            ),
            Identifier(h, { label: "Audience key", value: key, change: setKey }),
            error && Alert(h, { children: error }),
            h.button.class("primary").disabled(busy).children("Create audience"),
          ),
      })
    }
  },
)

export type QuerySeed = TableSeed | { query: Saved; values: Values }
type Props = StudioProps & {
  visual: boolean
  active: boolean
  seed?: QuerySeed
  draft: Config
  update: (draft: Config) => void
  addTile: (tile: Tile) => void
  notify: (message: string) => void
}

export const QueryEditor = screen(
  "QueryEditor",
  ({ visual }: Props) => {
    const saved = undefined as Saved | undefined
    const query = blank(visual)
    const values = {} as Values
    const result = undefined as Result | undefined
    const edited = false
    const dialog = undefined as "endpoint" | "freeze" | undefined
    const suggestions = [] as string[]
    const origin = query
    const showError = false
    return { saved, query, values, result, edited, dialog, suggestions, origin, showError }
  },
  (ui, { session, catalog, reload, visual, active, seed, addTile, notify, draft, update }) => {
    const [saved, select] = ui.bind("saved")
    const [query, setQuery] = ui.bind("query")
    const [values, bind] = ui.bind("values")
    const [result, setResult] = ui.bind("result")
    const [edited, edit] = ui.bind("edited")
    const [dialog, open] = ui.bind("dialog")
    const [suggestions, setSuggestions] = ui.bind("suggestions")
    const [origin, setOrigin] = ui.bind("origin")
    const [showError, displayError] = ui.bind("showError")
    const { run, busy, error } = ui.action()
    const consumed = ui.ref<QuerySeed>("consumed", null)
    const form = ui.ref<HTMLFormElement>("form", null)
    const noun = visual ? "insight" : "query"
    const options = catalog.queries.filter((q) => !!q.insight === visual)
    const approved = query.engine === "basin"
    const schema = query.engine ? (catalog.iceberg ?? []) : catalog.tables
    const disconnected =
      !schema.length && (query.engine === "iceberg" || (approved && !catalog.lakeReports?.length))
    const latest =
      saved &&
      Math.max(saved.version, ...catalog.queries.filter((q) => q.name === saved.name).map((q) => q.version))
    const pinned = saved && !edited ? saved : undefined
    const source = query.insight?.source ?? "events"
    const sources = catalog.tables.filter((t) =>
      ["event", "user_id", "timestamp", "properties"].every((key) => Object.hasOwn(t.columns, key)),
    )
    ui.effect(
      "suggest-events",
      Effect.gen(function* () {
        setSuggestions([])
        if (!visual || !active || !catalog.tables.some((t) => t.name === source && t.rows)) return
        yield* post<Result>(session, {
          op: "preview",
          query: {
            // The visual builder and its suggestions share the local event projection.
            ...baseQuery(),
            chart: "table",
            sql: eventsSQL.replace("FROM events", 'FROM "' + source + '"') + " LIMIT 100",
            name: "suggestions",
            title: "Event names",
          },
          values: {},
        }).pipe(
          Effect.match({
            onSuccess: (r) => setSuggestions(r.rows.map((row) => String(row.label))),
            // Event names can always be typed directly.
            onFailure: () => undefined,
          }),
        )
      }),
      [session, visual, active, catalog, source],
    )

    function load(next?: Saved, initial = blank(visual), entered: Values = {}) {
      select(next)
      setOrigin(initial)
      displayError(false)
      open(undefined)
      if (next) {
        const { version, createdAt, ...definition } = next
        setQuery(definition)
      } else setQuery(initial)
      bind(entered)
      setResult(undefined)
      edit(false)
    }
    // Wait for an in-flight preview or publication before switching sources,
    // so the previous request can never populate the next draft's results.
    ui.observe(
      "OpenQuery",
      () => {
        if (!seed || busy || seed === consumed.current) return
        consumed.current = seed
        if (edited && !window.confirm("Discard edits to this " + noun + "?")) return
        if ("query" in seed) load(seed.query, undefined, seed.values)
        else load(undefined, blank(visual, seed))
      },
      [seed, busy],
    )
    function change(next: QuerySpec, keepResult = false) {
      displayError(false)
      edit(true)
      setQuery(next)
      if (!keepResult) setResult(undefined)
    }
    function execute(refresh = false) {
      if (disconnected || busy || !form.current?.reportValidity()) return
      displayError(true)
      setResult(undefined)
      run(
        Effect.gen(function* () {
          const action = pinned
            ? { op: "run" as const, name: pinned.name, version: pinned.version, values, refresh }
            : {
                op: "preview" as const,
                query: { ...query, title: query.title || "Preview", name: query.name || "preview" },
                values,
              }
          setResult(yield* post<Result>(session, action))
        }),
      )
    }
    function publish() {
      if (disconnected || busy || !form.current?.reportValidity()) return
      displayError(true)
      run(
        Effect.gen(function* () {
          const result = yield* post<{ version: number }>(session, {
            op: "save",
            query,
            expected: saved?.version ?? 0,
          })
          const next = { ...query, version: result.version, createdAt: Date.now() }
          load(next, undefined, values)
          notify("Published " + ref(next) + ". Existing dashboards keep their pinned version.")
          reload()
        }),
      )
    }
    function addMetric(q: Saved) {
      displayError(true)
      run(
        Effect.gen(function* () {
          const { ref: key, rule } = yield* post<{ ref: string; rule: EventRule }>(session, {
            op: "metric",
            name: q.name,
            version: q.version,
          })
          if (Object.hasOwn(draft.events ?? {}, key))
            return yield* Effect.fail(
              new Error("This key already exists in the event catalog. Review it before mapping."),
            )
          update(
            yield* validateInput(() =>
              validateConfig({ ...draft, events: { ...draft.events, [key]: rule } }),
            ),
          )
          notify(
            "Added " +
              key +
              " to the draft. Open Event catalog and choose Map events to use it in an experiment.",
          )
        }),
      )
    }
    const selected = saved ? ref(saved) : ""
    return (h) => {
      return h.div.class("stack").children(
        h.div.class("between studio-wrap").children(
          h.select
            .attr("aria-label", "Saved " + noun)
            .class("studio-picker")
            .disabled(busy)
            .value(selected)
            .prop("onchange", (e: DomEvent<HTMLSelectElement, globalThis.Event>) => {
              if (edited && !window.confirm("Discard edits to this " + noun + "?")) {
                e.currentTarget.value = selected
                return
              }
              load(options.find((q) => ref(q) === e.target.value))
            })
            .children(
              h.option
                .attr("value", "")
                .children("New ", noun, !visual && " · " + (saved ? "Iceberg" : engineLabel(query))),
              saved &&
                !options.some((q) => ref(q) === selected) &&
                h.option
                  .attr("value", selected)
                  .children(saved.title, " · ", selected, !visual && " · " + engineLabel(saved)),
              options.map((q) =>
                h.option
                  .attr("value", ref(q))
                  .key(ref(q))
                  .children(q.title, " · ", ref(q), !visual && " · " + engineLabel(q)),
              ),
            ),
          h.div.class("inline studio-wrap").children(
            edited &&
              h.button
                .on(
                  "click",
                  handle(() => load(saved, origin)),
                )
                .disabled(busy)
                .children(RotateCcw(h), "Reset"),
            h.button
              .on(
                "click",
                handle(() => {
                  if (!edited || window.confirm("Discard edits to this " + noun + "?")) load()
                }),
              )
              .disabled(busy)
              .children(Plus(h), "New ", noun),
          ),
        ),
        !visual &&
          !!catalog.lakeReports?.length &&
          h.div.class("inline studio-wrap").children(
            h.strong("Approved Basin reports"),
            catalog.lakeReports.map((spec) =>
              h.button
                .disabled(busy)
                .on(
                  "click",
                  handle(() => {
                    if (edited && !window.confirm("Discard query edits?")) return
                    const latest = catalog.queries
                      .filter((q) => q.name === spec.name && q.engine === "basin")
                      .sort((a, b) => b.version - a.version)[0]
                    load(latest, spec)
                    if (latest) change(spec)
                  }),
                )
                .key(spec.name)
                .children(spec.name),
            ),
          ),
        h.div.class("studio-workbench").children(
          h.form
            .onMount(BindElement({ ref: form }))
            .class("card pad stack")
            .prop("onsubmit", (e: DomEvent<HTMLFormElement, globalThis.SubmitEvent>) => {
              e.preventDefault()
              execute()
            })
            .children(
              h.fieldset
                .disabled(busy)
                .class("stack")
                .children(
                  h.div.class("studio-fields").children(
                    h.label(
                      "Title",
                      h.input
                        .value(query.title)
                        .attr("maxlength", "100")
                        .attr("placeholder", visual ? "Active listeners" : "Weekly listeners")
                        .on(
                          "input",
                          handle((e) => {
                            const title = e.value
                            change({
                              ...query,
                              title,
                              name:
                                !approved && !saved && identifier(query.title) === query.name
                                  ? identifier(title)
                                  : query.name,
                            })
                          }),
                        ),
                    ),
                    h.label(
                      "Query key",
                      h.input
                        .class("mono")
                        .attr("maxlength", "48")
                        .attr("pattern", namePattern)
                        .attr("placeholder", "weekly_listeners")
                        .disabled(!!saved || approved)
                        .value(query.name)
                        .on(
                          "input",
                          handle((e) => change({ ...query, name: e.value })),
                        ),
                    ),
                  ),
                  query.insight
                    ? InsightBuilder(h, {
                        insight: query.insight,
                        suggestions,
                        sources: sources.map((t) => t.name),
                        sessionSources: sources
                          .filter((t) => Object.hasOwn(t.columns, "session_id"))
                          .map((t) => t.name),
                        change: (insight) => {
                          change({
                            ...query,
                            sql: undefined,
                            insight,
                            ...displayChange(query.insight!, insight),
                          })
                        },
                      })
                    : group(
                        h.div
                          .class("sql-engine")
                          .attr("data-engine", query.engine ?? "local")
                          .children(
                            Database(h),
                            h.strong(engineLabel(query)),
                            h.span(
                              disconnected
                                ? "Connection required"
                                : query.engine === "iceberg"
                                  ? "Basin SQL"
                                  : approved
                                    ? "Iceberg"
                                    : "Local tables only",
                            ),
                            !query.engine &&
                              !!catalog.iceberg?.length &&
                              h.button
                                .attr("type", "button")
                                .on(
                                  "click",
                                  handle(() => change({ ...query, engine: "iceberg" })),
                                )
                                .children("Use Iceberg"),
                          ),
                        SqlEditor(h, {
                          label: "SQL",
                          readOnly: approved,
                          rows: 9,
                          value: query.sql ?? "",
                          run: () => execute(),
                          change: (sql) => {
                            const names = parameterNames(sql)
                            change({
                              ...query,
                              insight: undefined,
                              sql,
                              params: Object.fromEntries(
                                names.map((k) => [
                                  k,
                                  Object.hasOwn(query.params, k) ? query.params[k] : "text",
                                ]),
                              ),
                            })
                            bind(
                              Object.fromEntries(Object.entries(values).filter(([k]) => names.includes(k))),
                            )
                          },
                        }),
                        h.small(
                          approved
                            ? "The operator defines this report’s SQL and parameter types. Choose New query to write your own Iceberg SQL."
                            : [
                                "Use one SELECT or WITH statement. Type ",
                                h.code(":name"),
                                " to bind a parameter. For charts, return label and value with an optional series column.",
                              ],
                        ),
                        !approved &&
                          !!schema.length &&
                          h.details.class("studio-schema").children(
                            h.summary(
                              ChevronRight(h),
                              "Browse tables",
                              h.span.class("badge").children(String(schema.length)),
                            ),
                            schema.map((t) =>
                              h.div
                                .key(t.name)
                                .children(
                                  h.strong.class("mono").children(t.name),
                                  h.div
                                    .class("inline studio-wrap sql-columns")
                                    .children(
                                      Object.entries(t.columns).map(([key, type]) =>
                                        h.span.class("badge mono").key(key).children(key, " · ", type),
                                      ),
                                    ),
                                ),
                            ),
                          ),
                        Object.keys(query.params).length > 0 &&
                          h.div.class("studio-fields").children(
                            Object.entries(query.params).map(([name, type]) =>
                              h.label.key(name).children(
                                "Type of :",
                                name,
                                h.select
                                  .value(type)
                                  .disabled(approved)
                                  .on(
                                    "change",
                                    handle((e) => {
                                      change({
                                        ...query,
                                        params: { ...query.params, [name]: e.value as Params[string] },
                                      })
                                      const next = { ...values }
                                      delete next[name]
                                      bind(next)
                                    }),
                                  )
                                  .children(
                                    h.option.attr("value", "text").children("Text"),
                                    h.option.attr("value", "number").children("Number"),
                                    h.option.attr("value", "boolean").children("Boolean"),
                                  ),
                              ),
                            ),
                          ),
                        ParameterValues(h, {
                          params: query.params,
                          values,
                          change: (next) => {
                            bind(next)
                            displayError(false)
                            setResult(undefined)
                          },
                        }),
                      ),
                  h.div.class("studio-fields").children(
                    FormatType(h, {
                      value: query.format,
                      change: (format) => change({ ...query, format }, true),
                    }),
                    ChartType(h, {
                      value: query.chart,
                      change: (chart) => change({ ...query, chart }, true),
                    }),
                    h.label(
                      "Cache in seconds",
                      h.input
                        .attr("type", "number")
                        .attr("required", "")
                        .attr("min", "0")
                        .attr("max", "86400")
                        .value(String(Number.isFinite(query.ttlSeconds) ? query.ttlSeconds : ""))
                        .prop("oninput", (e: DomEvent<HTMLInputElement>) =>
                          change({ ...query, ttlSeconds: e.target.valueAsNumber }),
                        ),
                    ),
                  ),
                  h.div.class("inline studio-wrap").children(
                    h.button
                      .attr("type", "submit")
                      .class("primary")
                      .disabled(disconnected)
                      .children(Play(h), pinned ? "Run query" : "Preview"),
                    pinned
                      ? h.button
                          .attr("type", "button")
                          .disabled(disconnected)
                          .on(
                            "click",
                            handle(() => execute(true)),
                          )
                          .children("Run without cache")
                      : h.button
                          .attr("type", "button")
                          .disabled(
                            disconnected || !query.name || !query.title.trim() || latest !== saved?.version,
                          )
                          .on("click", handle(publish))
                          .children("Publish v", String((saved?.version ?? 0) + 1)),
                  ),
                  saved &&
                    latest !== saved.version &&
                    h.small("This version is archived. Open the latest version to publish changes."),
                  showError && error && Alert(h, { children: error }),
                ),
            ),
          h.section.class("stack card pad").children(
            h.div
              .class("between")
              .children(
                h.h2("Results"),
                pinned && h.span.class("badge mono").children("v", String(pinned.version)),
              ),
            disconnected
              ? h.div
                  .class("sql-connect")
                  .attr("role", "status")
                  .children(
                    h.h3("Connect Iceberg"),
                    h.p(
                      "Add the warehouse and read token for ",
                      h.strong(session.env),
                      " to the Worker’s",
                      " ",
                      h.code("WAYSTONE_LAKE"),
                      " secret. Deploy the configuration, then refresh Studio.",
                    ),
                    h.small("You can keep editing this draft while you connect."),
                    h.button
                      .class("start")
                      .attr("type", "button")
                      .on("click", handle(reload))
                      .children(RotateCcw(h), " Refresh connection"),
                  )
              : result
                ? Output(h, { result, mode: query.chart, format: query.format })
                : h.div
                    .class("studio-placeholder")
                    .children(
                      visual ? Braces(h) : SquareTerminal(h),
                      h.p(busy ? "Working…" : "Run this " + noun + " to inspect the results."),
                    ),
            pinned &&
              !disconnected &&
              h.div.class("inline studio-wrap").children(
                h.button
                  .attr("type", "button")
                  .disabled(busy)
                  .on(
                    "click",
                    handle(() => {
                      if (form.current?.reportValidity())
                        addTile({
                          name: pinned.name,
                          version: pinned.version,
                          chart: pinned.chart,
                          format: pinned.format,
                          values,
                        })
                    }),
                  )
                  .children(CirclePlus(h), "Add to dashboard"),
                h.button
                  .attr("type", "button")
                  .on(
                    "click",
                    handle(() => open("endpoint")),
                  )
                  .children(Braces(h), "Endpoint"),
                result?.columns.includes("user_id") &&
                  !result.truncated &&
                  !result.stale &&
                  h.button
                    .disabled(busy)
                    .on(
                      "click",
                      handle(() => open("freeze")),
                    )
                    .children(Snowflake(h), "Freeze audience"),
                isEventMetric(pinned.insight) &&
                  h.button
                    .disabled(busy)
                    .on(
                      "click",
                      handle(() => addMetric(pinned)),
                    )
                    .children(FlaskConical(h), "Use in experiment"),
              ),
            !pinned &&
              !disconnected &&
              result &&
              h.small("Publish a version to add it to a dashboard or call it from an app."),
          ),
        ),
        dialog === "endpoint" &&
          pinned &&
          Endpoint(h, { session, query: pinned, values, close: () => open(undefined) }),
        dialog === "freeze" &&
          pinned &&
          Freeze(h, {
            session,
            query: pinned,
            values,
            close: () => open(undefined),
            done: (key) => {
              open(undefined)
              notify("Created " + key + ". Use this reference in flag targeting or experiment eligibility.")
            },
          }),
      )
    }
  },
)
