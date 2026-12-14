import { isEventMetric } from "../core/insights"
import { useEffect, useRef, useState } from "react"
import {
  Braces,
  ChevronRight,
  CirclePlus,
  FlaskConical,
  Play,
  Plus,
  RotateCcw,
  Snowflake,
  SquareTerminal,
} from "lucide-react"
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
  useAction,
  type Saved,
  type StudioProps,
} from "./studio-ui"
import { InsightBuilder, newTrend, displayChange } from "./studio-insight"

const eventsSQL = "SELECT event AS label, count(*) AS value\nFROM events\nGROUP BY event\nORDER BY value DESC"
const blank = (visual: boolean, sql = eventsSQL): QuerySpec => {
  const base = { name: "", title: "", ttlSeconds: 300, params: {} }
  return visual ? { ...base, chart: "line", insight: newTrend() } : { ...base, chart: "table", sql }
}

function parameterNames(sql: string) {
  const parts = sql.match(/'(?:[^']|'')*'|"(?:[^"]|"")*"|:[a-z][a-z0-9_]*/g) ?? []
  return [...new Set(parts.filter((s) => s.startsWith(":")).map((s) => s.slice(1)))]
}
function Endpoint({
  session,
  query,
  values,
  close,
}: {
  session: Session
  query: Saved
  values: Values
  close: () => void
}) {
  const [key, show] = useState("")
  const [revoked, setRevoked] = useState(false)
  const { run, busy, error } = useAction()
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
                "Revoke the current key for " + ref(query) + "? Apps using it will lose access immediately.",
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
}

function Freeze({
  session,
  query,
  values,
  close,
  done,
}: {
  session: Session
  query: Saved
  values: Values
  close: () => void
  done: (ref: string) => void
}) {
  const [key, setKey] = useState("")
  const { run, busy, error } = useAction()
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
}

export type QuerySeed = { sql: string } | { query: Saved; values: Values }
type Props = StudioProps & {
  visual: boolean
  active: boolean
  seed?: QuerySeed
  draft: Config
  update: (draft: Config) => void
  addTile: (tile: Tile) => void
  notify: (message: string) => void
}

export function QueryEditor({
  session,
  catalog,
  reload,
  visual,
  active,
  seed,
  addTile,
  notify,
  draft,
  update,
}: Props) {
  const [saved, select] = useState<Saved>()
  const [query, setQuery] = useState<QuerySpec>(() => blank(visual))
  const [values, bind] = useState<Values>({})
  const [result, setResult] = useState<Result>()
  const [edited, edit] = useState(false)
  const [dialog, open] = useState<"endpoint" | "freeze">()
  const [suggestions, setSuggestions] = useState<string[]>([])
  const { run, busy, error } = useAction()
  const form = useRef<HTMLFormElement>(null)
  const noun = visual ? "insight" : "query"
  const options = catalog.queries.filter((q) => !!q.insight === visual)
  const latest =
    saved &&
    Math.max(saved.version, ...catalog.queries.filter((q) => q.name === saved.name).map((q) => q.version))
  const pinned = saved && !edited ? saved : undefined
  const source = query.insight?.source ?? "events"
  const sources = catalog.tables.filter((t) =>
    ["event", "user_id", "timestamp", "properties"].every((key) => Object.hasOwn(t.columns, key)),
  )
  useEffect(() => {
    setSuggestions([])
    if (!visual || !active || !catalog.tables.some((t) => t.name === source && t.rows)) return
    const controller = new AbortController()
    post<Result>(
      session,
      {
        op: "preview",
        query: {
          ...blank(false, eventsSQL.replace("FROM events", 'FROM "' + source + '"') + " LIMIT 100"),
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
  }, [session, visual, active, catalog, source])

  function load(next?: Saved, sql?: string, entered: Values = {}) {
    select(next)
    if (next) {
      const { version, createdAt, ...definition } = next
      setQuery(definition)
    } else setQuery(blank(visual, sql))
    bind(entered)
    setResult(undefined)
    edit(false)
  }
  useEffect(() => {
    if (!seed || (edited && !window.confirm("Discard edits to this " + noun + "?"))) return
    if ("query" in seed) load(seed.query, undefined, seed.values)
    else load(undefined, seed.sql)
  }, [seed])
  function change(next: QuerySpec, keepResult = false) {
    edit(true)
    setQuery(next)
    if (!keepResult) setResult(undefined)
  }
  async function execute(refresh = false) {
    if (!form.current?.reportValidity()) return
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
    if (!form.current?.reportValidity()) return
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
            if (!edited || window.confirm("Discard edits to this " + noun + "?"))
              load(options.find((q) => ref(q) === e.target.value))
          }}
        >
          <option value="">New {noun}</option>
          {saved && !options.some((q) => ref(q) === selected) && (
            <option value={selected}>
              {saved.title} · {selected}
            </option>
          )}
          {options.map((q) => (
            <option key={ref(q)} value={ref(q)}>
              {q.title} · {ref(q)}
            </option>
          ))}
        </select>
        <div className="inline studio-wrap">
          {edited && (
            <button onClick={() => load(saved)} disabled={busy}>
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
          <strong>Iceberg reports</strong>
          {catalog.lakeReports.map((spec) => (
            <button
              key={spec.name}
              disabled={busy}
              onClick={() => {
                if (edited && !window.confirm("Discard query edits?")) return
                const latest = catalog.queries
                  .filter((q) => q.name === spec.name)
                  .sort((a, b) => b.version - a.version)[0]
                load(latest)
                change(spec)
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
                      name: !saved && identifier(query.title) === query.name ? identifier(title) : query.name,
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
                  disabled={!!saved}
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
                <label>
                  SQL
                  <textarea
                    value={query.sql}
                    className="studio-sql"
                    spellCheck={false}
                    rows={9}
                    maxLength={16384}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                        e.preventDefault()
                        void execute()
                      }
                    }}
                    onChange={(e) => {
                      const sql = e.target.value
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
                </label>
                <small>
                  {query.engine === "basin"
                    ? "This Iceberg report uses operator-approved Basin SQL."
                    : "Use one SQLite SELECT or WITH statement."}{" "}
                  Type <code>:name</code> to bind a parameter. For charts, return label and value with an
                  optional series column.
                </small>
                <details className="studio-schema">
                  <summary>
                    <ChevronRight />
                    Browse tables<span className="badge">{catalog.tables.length}</span>
                  </summary>
                  {catalog.tables.map((t) => (
                    <div key={t.name}>
                      <strong className="mono">{t.name}</strong>
                      <small>{Object.keys(t.columns).join(" · ")}</small>
                    </div>
                  ))}
                </details>
                {Object.keys(query.params).length > 0 && (
                  <div className="studio-fields">
                    {Object.entries(query.params).map(([name, type]) => (
                      <label key={name}>
                        Type of :{name}
                        <select
                          value={type}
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
              <button type="submit" className="primary">
                <Play />
                {pinned ? "Run query" : "Preview"}
              </button>
              {pinned ? (
                <button type="button" onClick={() => void execute(true)}>
                  Run without cache
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!query.name || !query.title.trim() || latest !== saved?.version}
                  onClick={publish}
                >
                  Publish v{(saved?.version ?? 0) + 1}
                </button>
              )}
            </div>
            {saved && latest !== saved.version && (
              <small>This version is archived. Open the latest version to publish changes.</small>
            )}
            {error && <Alert>{error}</Alert>}
          </fieldset>
        </form>
        <section className="stack card pad">
          <div className="between">
            <h2>Results</h2>
            {pinned && <span className="badge mono">v{pinned.version}</span>}
          </div>
          {result ? (
            <Output result={result} mode={query.chart} format={query.format} />
          ) : (
            <div className="studio-placeholder">
              {visual ? <Braces /> : <SquareTerminal />}
              <p>{busy ? "Working…" : "Run this " + noun + " to inspect the results."}</p>
            </div>
          )}
          {pinned && (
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
          {!pinned && result && (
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
}
