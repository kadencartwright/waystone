import { screen } from "./screen"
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
    return (
      <Modal title="Query endpoint" label={ref(query)} close={close} wide>
        <div className="modal-body stack">
          <p>Send this request from a trusted server. Keep the version key in a secret store.</p>
          <label>
            POST
            <input
              className="mono"
              readOnly
              onFocus={(e) => e.target.select()}
              value={location.origin + "/v1/" + session.env + "/queries/" + query.name}
            />
          </label>
          <label>
            JSON body
            <textarea readOnly rows={7} value={pretty(body)} onFocus={(e) => e.target.select()} />
          </label>
          <small>
            Send Content-Type application/json and an Authorization header with Bearer followed by the key.
          </small>
          {error && <Alert>{error}</Alert>}
          {revoked && <Alert success>Revoked the previous key. Reveal the new key to update your app.</Alert>}
          {key ? (
            <label>
              Version key
              <input className="mono" readOnly value={key} onFocus={(e) => e.target.select()} />
            </label>
          ) : (
            <button
              className="start"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  show(
                    (
                      await post<{ key: string }>(session, {
                        op: "key",
                        name: query.name,
                        version: query.version,
                      })
                    ).key,
                  )
                })
              }
            >
              Reveal version key
            </button>
          )}
          <button
            className="danger"
            disabled={busy || revoked}
            onClick={() => {
              if (
                !window.confirm(
                  "Revoke the current key for " +
                    ref(query) +
                    "? Apps using it will lose access immediately.",
                )
              )
                return
              void run(async () => {
                await post(session, { op: "revoke", name: query.name, version: query.version })
                show("")
                setRevoked(true)
              })
            }}
          >
            Revoke current key
          </button>
        </div>
      </Modal>
    )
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
    return (
      <Modal title="Freeze audience" label={ref(query)} close={() => !busy && close()}>
        <form
          className="modal-body stack"
          onSubmit={(e) => {
            e.preventDefault()
            void run(async () => {
              const result = await post<{ ref: string }>(session, {
                op: "freeze",
                name: query.name,
                version: query.version,
                key,
                values,
              })
              done(result.ref)
            })
          }}
        >
          <p>
            Run this version with the current parameters and save its user IDs as a fixed audience. Future
            results won’t change membership.
          </p>
          <Identifier label="Audience key" value={key} change={setKey} />
          {error && <Alert>{error}</Alert>}
          <button className="primary" disabled={busy}>
            Create audience
          </button>
        </form>
      </Modal>
    )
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
    ui.observe(
      "suggest-events",
      () => {
        setSuggestions([])
        if (!visual || !active || !catalog.tables.some((t) => t.name === source && t.rows)) return
        const controller = new AbortController()
        post<Result>(
          session,
          {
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
          },
          controller.signal,
        ).then(
          (r) => {
            if (!controller.signal.aborted) setSuggestions(r.rows.map((row) => String(row.label)))
          },
          () => {
            /* Event names can always be typed directly. */
          },
        )
        return () => controller.abort()
      },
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
    async function execute(refresh = false) {
      if (disconnected || busy || !form.current?.reportValidity()) return
      displayError(true)
      setResult(undefined)
      await run(async () => {
        const action = pinned
          ? { op: "run" as const, name: pinned.name, version: pinned.version, values, refresh }
          : {
              op: "preview" as const,
              query: { ...query, title: query.title || "Preview", name: query.name || "preview" },
              values,
            }
        setResult(await post<Result>(session, action))
      })
    }
    function publish() {
      if (disconnected || busy || !form.current?.reportValidity()) return
      displayError(true)
      void run(async () => {
        const result = await post<{ version: number }>(session, {
          op: "save",
          query,
          expected: saved?.version ?? 0,
        })
        const next = { ...query, version: result.version, createdAt: Date.now() }
        load(next, undefined, values)
        notify("Published " + ref(next) + ". Existing dashboards keep their pinned version.")
        reload()
      })
    }
    function addMetric(q: Saved) {
      displayError(true)
      void run(async () => {
        const { ref: key, rule } = await post<{ ref: string; rule: EventRule }>(session, {
          op: "metric",
          name: q.name,
          version: q.version,
        })
        if (Object.hasOwn(draft.events ?? {}, key))
          throw Error("This key already exists in the event catalog. Review it before mapping.")
        update(validateConfig({ ...draft, events: { ...draft.events, [key]: rule } }))
        notify(
          "Added " +
            key +
            " to the draft. Open Event catalog and choose Map events to use it in an experiment.",
        )
      })
    }
    const selected = saved ? ref(saved) : ""
    return (
      <div className="stack">
        <div className="between studio-wrap">
          <select
            aria-label={"Saved " + noun}
            className="studio-picker"
            disabled={busy}
            value={selected}
            onChange={(e) => {
              if (edited && !window.confirm("Discard edits to this " + noun + "?")) {
                e.currentTarget.value = selected
                return
              }
              load(options.find((q) => ref(q) === e.target.value))
            }}
          >
            <option value="">
              New {noun}
              {!visual && " · " + (saved ? "Iceberg" : engineLabel(query))}
            </option>
            {saved && !options.some((q) => ref(q) === selected) && (
              <option value={selected}>
                {saved.title} · {selected}
                {!visual && " · " + engineLabel(saved)}
              </option>
            )}
            {options.map((q) => (
              <option key={ref(q)} value={ref(q)}>
                {q.title} · {ref(q)}
                {!visual && " · " + engineLabel(q)}
              </option>
            ))}
          </select>
          <div className="inline studio-wrap">
            {edited && (
              <button onClick={() => load(saved, origin)} disabled={busy}>
                <RotateCcw />
                Reset
              </button>
            )}
            <button
              onClick={() => {
                if (!edited || window.confirm("Discard edits to this " + noun + "?")) load()
              }}
              disabled={busy}
            >
              <Plus />
              New {noun}
            </button>
          </div>
        </div>
        {!visual && !!catalog.lakeReports?.length && (
          <div className="inline studio-wrap">
            <strong>Approved Basin reports</strong>
            {catalog.lakeReports.map((spec) => (
              <button
                key={spec.name}
                disabled={busy}
                onClick={() => {
                  if (edited && !window.confirm("Discard query edits?")) return
                  const latest = catalog.queries
                    .filter((q) => q.name === spec.name && q.engine === "basin")
                    .sort((a, b) => b.version - a.version)[0]
                  load(latest, spec)
                  if (latest) change(spec)
                }}
              >
                {spec.name}
              </button>
            ))}
          </div>
        )}
        <div className="studio-workbench">
          <form
            ref={form}
            className="card pad stack"
            onSubmit={(e) => {
              e.preventDefault()
              void execute()
            }}
          >
            <fieldset disabled={busy} className="stack">
              <div className="studio-fields">
                <label>
                  Title
                  <input
                    value={query.title}
                    maxLength={100}
                    placeholder={visual ? "Active listeners" : "Weekly listeners"}
                    onChange={(e) => {
                      const title = e.target.value
                      change({
                        ...query,
                        title,
                        name:
                          !approved && !saved && identifier(query.title) === query.name
                            ? identifier(title)
                            : query.name,
                      })
                    }}
                  />
                </label>
                <label>
                  Query key
                  <input
                    className="mono"
                    maxLength={48}
                    pattern={namePattern}
                    placeholder="weekly_listeners"
                    disabled={!!saved || approved}
                    value={query.name}
                    onChange={(e) => change({ ...query, name: e.target.value })}
                  />
                </label>
              </div>
              {query.insight ? (
                <InsightBuilder
                  insight={query.insight}
                  suggestions={suggestions}
                  sources={sources.map((t) => t.name)}
                  sessionSources={sources
                    .filter((t) => Object.hasOwn(t.columns, "session_id"))
                    .map((t) => t.name)}
                  change={(insight) => {
                    change({
                      ...query,
                      sql: undefined,
                      insight,
                      ...displayChange(query.insight!, insight),
                    })
                  }}
                />
              ) : (
                <>
                  <div className="sql-engine" data-engine={query.engine ?? "local"}>
                    <Database />
                    <strong>{engineLabel(query)}</strong>
                    <span>
                      {disconnected
                        ? "Connection required"
                        : query.engine === "iceberg"
                          ? "Basin SQL"
                          : approved
                            ? "Iceberg"
                            : "Local tables only"}
                    </span>
                    {!query.engine && !!catalog.iceberg?.length && (
                      <button type="button" onClick={() => change({ ...query, engine: "iceberg" })}>
                        Use Iceberg
                      </button>
                    )}
                  </div>
                  <SqlEditor
                    label="SQL"
                    readOnly={approved}
                    rows={9}
                    value={query.sql ?? ""}
                    run={() => void execute()}
                    change={(sql) => {
                      const names = parameterNames(sql)
                      change({
                        ...query,
                        insight: undefined,
                        sql,
                        params: Object.fromEntries(
                          names.map((k) => [k, Object.hasOwn(query.params, k) ? query.params[k] : "text"]),
                        ),
                      })
                      bind(Object.fromEntries(Object.entries(values).filter(([k]) => names.includes(k))))
                    }}
                  />
                  <small>
                    {approved ? (
                      "The operator defines this report’s SQL and parameter types. Choose New query to write your own Iceberg SQL."
                    ) : (
                      <>
                        Use one SELECT or WITH statement. Type <code>:name</code> to bind a parameter. For
                        charts, return label and value with an optional series column.
                      </>
                    )}
                  </small>
                  {!approved && !!schema.length && (
                    <details className="studio-schema">
                      <summary>
                        <ChevronRight />
                        Browse tables<span className="badge">{schema.length}</span>
                      </summary>
                      {schema.map((t) => (
                        <div key={t.name}>
                          <strong className="mono">{t.name}</strong>
                          <div className="inline studio-wrap sql-columns">
                            {Object.entries(t.columns).map(([key, type]) => (
                              <span className="badge mono" key={key}>
                                {key} · {type}
                              </span>
                            ))}
                          </div>
                        </div>
                      ))}
                    </details>
                  )}
                  {Object.keys(query.params).length > 0 && (
                    <div className="studio-fields">
                      {Object.entries(query.params).map(([name, type]) => (
                        <label key={name}>
                          Type of :{name}
                          <select
                            value={type}
                            disabled={approved}
                            onChange={(e) => {
                              change({
                                ...query,
                                params: { ...query.params, [name]: e.target.value as Params[string] },
                              })
                              const next = { ...values }
                              delete next[name]
                              bind(next)
                            }}
                          >
                            <option value="text">Text</option>
                            <option value="number">Number</option>
                            <option value="boolean">Boolean</option>
                          </select>
                        </label>
                      ))}
                    </div>
                  )}
                  <ParameterValues
                    params={query.params}
                    values={values}
                    change={(next) => {
                      bind(next)
                      displayError(false)
                      setResult(undefined)
                    }}
                  />
                </>
              )}
              <div className="studio-fields">
                <FormatType value={query.format} change={(format) => change({ ...query, format }, true)} />
                <ChartType value={query.chart} change={(chart) => change({ ...query, chart }, true)} />
                <label>
                  Cache in seconds
                  <input
                    type="number"
                    required
                    min={0}
                    max={86400}
                    value={Number.isFinite(query.ttlSeconds) ? query.ttlSeconds : ""}
                    onChange={(e) => change({ ...query, ttlSeconds: e.target.valueAsNumber })}
                  />
                </label>
              </div>
              <div className="inline studio-wrap">
                <button type="submit" className="primary" disabled={disconnected}>
                  <Play />
                  {pinned ? "Run query" : "Preview"}
                </button>
                {pinned ? (
                  <button type="button" disabled={disconnected} onClick={() => void execute(true)}>
                    Run without cache
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={disconnected || !query.name || !query.title.trim() || latest !== saved?.version}
                    onClick={publish}
                  >
                    Publish v{(saved?.version ?? 0) + 1}
                  </button>
                )}
              </div>
              {saved && latest !== saved.version && (
                <small>This version is archived. Open the latest version to publish changes.</small>
              )}
              {showError && error && <Alert>{error}</Alert>}
            </fieldset>
          </form>
          <section className="stack card pad">
            <div className="between">
              <h2>Results</h2>
              {pinned && <span className="badge mono">v{pinned.version}</span>}
            </div>
            {disconnected ? (
              <div className="sql-connect" role="status">
                <h3>Connect Iceberg</h3>
                <p>
                  Add the warehouse and read token for <strong>{session.env}</strong> to the Worker’s{" "}
                  <code>WAYSTONE_LAKE</code> secret. Deploy the configuration, then refresh Studio.
                </p>
                <small>You can keep editing this draft while you connect.</small>
                <button className="start" type="button" onClick={reload}>
                  <RotateCcw /> Refresh connection
                </button>
              </div>
            ) : result ? (
              <Output result={result} mode={query.chart} format={query.format} />
            ) : (
              <div className="studio-placeholder">
                {visual ? <Braces /> : <SquareTerminal />}
                <p>{busy ? "Working…" : "Run this " + noun + " to inspect the results."}</p>
              </div>
            )}
            {pinned && !disconnected && (
              <div className="inline studio-wrap">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    if (form.current?.reportValidity())
                      addTile({
                        name: pinned.name,
                        version: pinned.version,
                        chart: pinned.chart,
                        format: pinned.format,
                        values,
                      })
                  }}
                >
                  <CirclePlus />
                  Add to dashboard
                </button>
                <button type="button" onClick={() => open("endpoint")}>
                  <Braces />
                  Endpoint
                </button>
                {result?.columns.includes("user_id") && !result.truncated && !result.stale && (
                  <button disabled={busy} onClick={() => open("freeze")}>
                    <Snowflake />
                    Freeze audience
                  </button>
                )}
                {isEventMetric(pinned.insight) && (
                  <button disabled={busy} onClick={() => addMetric(pinned)}>
                    <FlaskConical />
                    Use in experiment
                  </button>
                )}
              </div>
            )}
            {!pinned && !disconnected && result && (
              <small>Publish a version to add it to a dashboard or call it from an app.</small>
            )}
          </section>
        </div>
        {dialog === "endpoint" && pinned && (
          <Endpoint session={session} query={pinned} values={values} close={() => open(undefined)} />
        )}
        {dialog === "freeze" && pinned && (
          <Freeze
            session={session}
            query={pinned}
            values={values}
            close={() => open(undefined)}
            done={(key) => {
              open(undefined)
              notify("Created " + key + ". Use this reference in flag targeting or experiment eligibility.")
            }}
          />
        )}
      </div>
    )
  },
)
