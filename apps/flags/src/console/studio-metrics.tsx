import { useState } from "react"
import { metricBinding, metricQueries, type MetricSpec, type PublishedMetric } from "../core/metrics"
import type { Config } from "../core/types"
import { validateConfig } from "../core/validation"
import { Alert } from "./ui"
import { Identifier, post, useAction, type StudioProps } from "./studio-ui"

export function Metrics({
  catalog,
  session,
  reload,
  inspect,
  draft,
  update,
  notify,
}: StudioProps & {
  inspect: (report: { name: string; version: number }) => void
  draft: Config
  update: (draft: Config) => void
  notify: (message: string) => void
}) {
  const [selected, set] = useState<PublishedMetric>()
  const [key, changeKey] = useState("")
  const [kind, changeKind] = useState<MetricSpec["kind"]>("people")
  const { busy, error, run } = useAction()
  const latest = catalog.metrics.find((m) => m.key === key)
  const [target, choose] = useState("")
  const eligible = draft.flags.filter(
    (f) =>
      f.experiment?.measurement &&
      (!f.experiment.primary.aggregation || f.experiment.primary.aggregation === "binary"),
  )
  function edit(m?: PublishedMetric) {
    set(m)
    changeKey(m?.key ?? "")
    changeKind(m?.kind ?? "people")
  }
  function pin(m: PublishedMetric) {
    void run(async () => {
      const next = structuredClone(draft)
      const study = next.flags.find((f) => f.key === target)?.experiment
      if (!study?.measurement) throw Error("Choose a mapped binary experiment in the flag draft.")
      const binding = metricBinding(m)
      if (binding.windowHours !== study.windowHours)
        throw Error("The experiment window must match this metric.")
      next.events ??= {}
      const previous = next.events[binding.ref]
      if (previous && JSON.stringify(previous) !== JSON.stringify(binding.rule))
        throw Error("The draft already contains a different rule with this key.")
      next.events[binding.ref] = binding.rule
      study.measurement.outcomes[study.primary.key] = binding.ref
      study.primary.definition = binding.definition
      update(validateConfig(next))
      notify(
        "Pinned " +
          m.key +
          " v" +
          m.revision +
          " to the draft. Use a new study ID for an existing experiment.",
      )
    })
  }
  return (
    <div className="studio-workbench">
      <form
        key={selected ? selected.key + selected.revision : "new"}
        className="card pad stack"
        onSubmit={(e) => {
          e.preventDefault()
          const fields = new FormData(e.currentTarget)
          void run(async () => {
            const title = String(fields.get("title"))
            const report = String(fields.get("report") ?? "")
            const metric: MetricSpec =
              kind === "sql"
                ? { kind, key, title, sql: String(fields.get("sql")), ...(report ? { report } : {}) }
                : {
                    kind,
                    key,
                    title,
                    windowHours: Number(fields.get("hours")),
                    rule: {
                      event: String(fields.get("event")),
                      source: fields.get("source") as "server" | "browser" | "either",
                      where: JSON.parse(String(fields.get("filters")) || "{}"),
                    },
                  }
            const published = await post<PublishedMetric>(session, {
              op: "defineMetric",
              expected: selected?.revision ?? 0,
              metric,
            })
            edit(published)
            notify("Published " + key + " v" + published.revision + ". Earlier revisions remain pinned.")
            reload()
          })
        }}
      >
        <div className="between">
          <h2>{selected ? "Revise metric" : "New metric"}</h2>
          {selected && (
            <button type="button" onClick={() => edit()}>
              New metric
            </button>
          )}
        </div>
        <label>
          Metric title
          <input
            required
            name="title"
            maxLength={88}
            defaultValue={selected?.title}
            placeholder="Weekly active listeners"
          />
        </label>
        <Identifier label="Metric key" value={key} change={changeKey} locked={!!selected} />
        <label>
          Definition
          <select value={kind} onChange={(e) => changeKind(e.target.value as MetricSpec["kind"])}>
            <option value="people">Unique people who performed an event</option>
            <option value="sql">People from a SQL query</option>
          </select>
        </label>
        {kind === "people" ? (
          <>
            <label>
              Event name
              <input
                required
                name="event"
                defaultValue={selected?.kind === "people" ? selected.rule.event : ""}
              />
            </label>
            <div className="studio-fields">
              <label>
                Lookback in hours
                <input
                  required
                  type="number"
                  min={1}
                  max={2160}
                  name="hours"
                  defaultValue={selected?.kind === "people" ? selected.windowHours : 168}
                />
              </label>
              <label>
                Event source
                <select
                  name="source"
                  defaultValue={selected?.kind === "people" ? selected.rule.source : "either"}
                >
                  <option value="either">Server and browser</option>
                  <option value="server">Server</option>
                  <option value="browser">Browser</option>
                </select>
              </label>
            </div>
            <label>
              Property filters (JSON)
              <textarea
                name="filters"
                rows={3}
                defaultValue={JSON.stringify(
                  selected?.kind === "people" ? (selected.rule.where ?? {}) : {},
                  null,
                  2,
                )}
              />
            </label>
            <small>
              Reports look back from now. Experiments measure the same event for this many hours after entry.
            </small>
          </>
        ) : (
          <>
            {!!catalog.lakeReports?.length && (
              <label>
                Query engine
                <select
                  name="report"
                  defaultValue={selected?.kind === "sql" ? selected.report : ""}
                  onChange={(e) => {
                    const sql = e.target.form?.elements.namedItem("sql") as HTMLTextAreaElement
                    sql.value =
                      catalog.lakeReports?.find((q) => q.name === e.target.value)?.sql ??
                      "SELECT user_id FROM events"
                  }}
                >
                  <option value="">Local SQLite</option>
                  {catalog.lakeReports
                    .filter((q) => !Object.keys(q.params).length)
                    .map((q) => (
                      <option key={q.name} value={q.name}>
                        Iceberg · {q.name}
                      </option>
                    ))}
                </select>
              </label>
            )}
            <label>
              Membership SQL
              <textarea
                required
                name="sql"
                rows={7}
                className="studio-sql"
                defaultValue={selected?.kind === "sql" ? selected.sql : "SELECT user_id FROM events"}
              />
            </label>
            <small>
              Return a user_id column. Use the result for reports or eligibility. Only event metrics can
              measure a live outcome.
            </small>
          </>
        )}
        {error && <Alert>{error}</Alert>}
        <button disabled={busy || latest?.revision !== selected?.revision} className="primary">
          Publish metric v{(selected?.revision ?? 0) + 1}
        </button>
      </form>
      <section className="card pad stack">
        <h2>Metric library</h2>
        {!catalog.metrics.length && (
          <p>Publish once to create a count report and a list of people for your audiences.</p>
        )}
        {!!eligible.length && (
          <label>
            Draft experiment
            <select value={target} onChange={(e) => choose(e.target.value)}>
              <option value="">Choose a flag</option>
              {eligible.map((f) => (
                <option key={f.key} value={f.key}>
                  {f.key} · {f.experiment!.windowHours}h
                </option>
              ))}
            </select>
          </label>
        )}
        {catalog.metrics.map((m) => (
          <section className="stack" key={m.key + "@" + m.revision}>
            <div className="between">
              <strong>{m.title}</strong>
              <span className="badge mono">
                {m.key} v{m.revision}
              </span>
            </div>
            <small>
              {m.kind === "sql" ? "SQL membership" : m.rule.event + " · " + m.windowHours + "h"}
              {Object.entries(m.models).map(([n, v]) => " · " + n + " v" + v)}
            </small>
            <div className="inline studio-wrap">
              <button onClick={() => edit(m)}>Definition</button>
              <button onClick={() => inspect(metricQueries(m).count)}>Count</button>
              <button onClick={() => inspect(metricQueries(m).members)}>Members</button>
              {m.kind === "people" && target && (
                <button disabled={busy} onClick={() => pin(m)}>
                  Pin as primary
                </button>
              )}
            </div>
          </section>
        ))}
      </section>
    </div>
  )
}
