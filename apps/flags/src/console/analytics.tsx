import { screen } from "./screen"
import { RefreshCw, Search } from "./icons"
import type { Config } from "../core/types"
import { request, getResource, type Session } from "./api"
import { Alert, Heading, Toggle, count, errorText } from "./ui"
import "./analytics.css"

type Activity = {
  totals: { calls: number; subjects: number; decisions: number }
  breakdown: Array<{ flag: string; variant: string; subjects: number; decisions: number; served: number }>
  timeline: Array<{ day: string; subjects: number; decisions: number }>
  recent: Array<{
    id: number
    recorded: number
    version: number
    source: string
    subject: string
    flag: string
    variant: string
    rule?: string
    reason: string
    experiment?: string
  }>
}

function Chart({ timeline, days }: { timeline: Activity["timeline"]; days: number }) {
  const max = Math.max(1, ...timeline.map((d) => d.decisions))
  const end = new Date().toISOString().slice(0, 10)
  const buckets = Array.from({ length: days }, (_, i) =>
    new Date(Date.parse(end) - (days - i - 1) * 86400000).toISOString().slice(0, 10),
  )
  return (
    <div className="stack">
      <h3>Recorded decisions per UTC day</h3>
      <div className="history-chart">
        {buckets.map((day) => {
          const entry = timeline.find((d) => d.day === day)
          const n = entry?.decisions ?? 0
          const label = day + " · " + count(n) + " decisions · " + count(entry?.subjects ?? 0) + " subjects"
          return (
            <div
              key={day}
              tabIndex={0}
              aria-label={label}
              title={label}
              style={{ height: Math.max(1, (100 * n) / max) + "%" }}
            >
              {days <= 7 && n > 0 && <small>{count(n)}</small>}
            </div>
          )
        })}
      </div>
      <div className="between">
        <small>{buckets[0]}</small>
        <small>{end}</small>
      </div>
    </div>
  )
}
export const Analytics = screen(
  "Analytics",
  ({
    draft,
  }: {
    admin: boolean
    session: Session
    draft: Config
    update: (config: Config) => void
    readOnly: boolean
  }) => {
    const filters = { key: "", subjectId: "", days: 7 }
    const query = filters
    const live = false
    const report = undefined as Activity | undefined
    const error = ""
    const busy = false
    const rate = String((draft.analytics?.sampleRate ?? 0) / 100)
    const days = String(draft.analytics?.retentionDays ?? 7)
    const saved = false
    return { filters, query, live, report, error, busy, rate, days, saved }
  },
  (ui, { session, draft, update, readOnly, admin }) => {
    const [filters, setFilters] = ui.bind("filters")
    const [query, run] = ui.bind("query")
    const [live, toggle] = ui.bind("live")
    const [report, setReport] = ui.bind("report")
    const [error, setError] = ui.bind("error")
    const [busy, setBusy] = ui.bind("busy")
    const [rate, setRate] = ui.bind("rate")
    const [days, setDays] = ui.bind("days")
    const [saved, setSaved] = ui.bind("saved")
    ui.observe(
      "sampling-settings",
      () => {
        setRate(String((draft.analytics?.sampleRate ?? 0) / 100))
        setDays(String(draft.analytics?.retentionDays ?? 7))
      },
      [draft.analytics],
    )
    ui.observe(
      "recent-activity",
      () => {
        const controller = new AbortController()
        let timer: ReturnType<typeof setTimeout>
        async function refresh() {
          setBusy(true)
          try {
            const data = await request<Activity>(
              session,
              "analytics",
              { days: query.days, key: query.key || undefined, subjectId: query.subjectId || undefined },
              controller.signal,
              "POST",
            )
            if (!controller.signal.aborted) {
              setReport(data)
              setError("")
            }
          } catch (e) {
            if (!controller.signal.aborted) setError(errorText(e))
          } finally {
            if (!controller.signal.aborted) {
              setBusy(false)
              if (live) timer = setTimeout(refresh, 15000)
            }
          }
        }
        void refresh()
        return () => {
          controller.abort()
          clearTimeout(timer)
        }
      },
      [session, live, query],
    )
    return (
      <>
        <Heading
          title="Analytics"
          subtitle="Check incoming product events and explore sampled flag evaluations."
        >
          <div className="inline">
            <Toggle label="Live updates" on={live} change={() => toggle(!live)} />
            Live updates
            <button disabled={busy} onClick={() => run({ ...query })}>
              <RefreshCw />
              Refresh
            </button>
          </div>
        </Heading>
        <div className="stack">
          <ProductActivity session={session} />
          <details className="card pad" open={!draft.analytics?.sampleRate || undefined}>
            <summary>
              Evaluation history ·{" "}
              {draft.analytics?.sampleRate
                ? draft.analytics.sampleRate / 100 + "% of subjects"
                : "Off in draft"}
            </summary>
            <div className="stack">
              <p>
                Record flag keys, variants, matched rule names, release and pseudonymous subject IDs. Local
                SDK reads and simulator runs stay private. Higher sampling increases D1 storage and writes.
                Retention applies to new records.
              </p>
              <form
                className="triple bottom"
                onSubmit={(e) => {
                  e.preventDefault()
                  update({
                    ...draft,
                    analytics: { sampleRate: Math.round(Number(rate) * 100), retentionDays: Number(days) },
                  })
                  setSaved(true)
                }}
              >
                <label>
                  Sample (%)
                  <input
                    type="number"
                    min="0"
                    max="100"
                    required
                    step="0.01"
                    disabled={readOnly}
                    value={rate}
                    onChange={(e) => {
                      setRate(e.target.value)
                      setSaved(false)
                    }}
                  />
                </label>
                <label>
                  Retention (days)
                  <input
                    type="number"
                    min="1"
                    max="90"
                    required
                    disabled={readOnly}
                    value={days}
                    onChange={(e) => {
                      setDays(e.target.value)
                      setSaved(false)
                    }}
                  />
                </label>
                {!readOnly && <button className="primary">Save to draft</button>}
              </form>
              {saved && (
                <small role="status">History settings saved to draft. Publish the draft to apply them.</small>
              )}
            </div>
          </details>
          <form
            className="card pad stack"
            onSubmit={(e) => {
              e.preventDefault()
              run({ ...filters })
            }}
          >
            <div className="triple">
              <label>
                Flag key
                <input
                  list="analytics-keys"
                  placeholder="All flags"
                  value={filters.key}
                  onChange={(e) => setFilters({ ...filters, key: e.target.value })}
                />
              </label>
              <datalist id="analytics-keys">
                {draft.flags.map((f) => (
                  <option key={f.key} value={f.key} />
                ))}
              </datalist>
              {admin && (
                <label>
                  Subject ID
                  <input
                    placeholder="All subjects"
                    autoComplete="off"
                    value={filters.subjectId}
                    onChange={(e) => setFilters({ ...filters, subjectId: e.target.value })}
                  />
                </label>
              )}
              <label>
                Time range
                <select
                  value={filters.days}
                  onChange={(e) => setFilters({ ...filters, days: Number(e.target.value) })}
                >
                  {[1, 7, 30, 90].map((d) => (
                    <option key={d} value={d}>
                      {d === 1 ? "Today" : "Last " + d + " days"}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <button className="start" disabled={busy}>
              <Search />
              Apply filters
            </button>
          </form>
          {error && <Alert>{error}</Alert>}
          {report && (
            <>
              <div className="triple">
                {[
                  ["Recorded calls", report.totals.calls],
                  ["Flag decisions", report.totals.decisions],
                  ["Distinct subjects", report.totals.subjects],
                ].map(([title, n]) => (
                  <section className="card pad" key={title}>
                    <small>{title}</small>
                    <h2>{count(Number(n))}</h2>
                  </section>
                ))}
              </div>
              {!report.totals.calls ? (
                <div className="card empty">
                  <h2>No recorded decisions</h2>
                  <p>
                    Check the filters and publish a positive sample rate. Evaluate a flag with a server or
                    browser SDK, then refresh.
                  </p>
                </div>
              ) : (
                <>
                  <section className="card pad stack">
                    <Chart timeline={report.timeline} days={query.days} />
                    <h3>Reach by variant</h3>
                    <small>
                      Up to 200 combinations by decision count. Served excludes fallbacks. A subject can see
                      multiple variants.
                    </small>
                    <div className="table-wrap">
                      <table>
                        <thead>
                          <tr>
                            <th>Flag</th>
                            <th>Variant</th>
                            <th>Decisions</th>
                            <th>Served</th>
                            <th>Subjects</th>
                          </tr>
                        </thead>
                        <tbody>
                          {report.breakdown.map((d) => (
                            <tr key={d.flag + ":" + d.variant}>
                              <td>
                                <code>{d.flag}</code>
                              </td>
                              <td>{d.variant}</td>
                              <td>{count(d.decisions)}</td>
                              <td>{count(d.served)}</td>
                              <td>{count(d.subjects)}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </section>
                  {admin && (
                    <section className="card pad stack">
                      <h2>Recent decisions</h2>
                      <small>Latest 100 matching decisions. Live updates refresh every 15 seconds.</small>
                      <div className="table-wrap">
                        <table>
                          <thead>
                            <tr>
                              <th>Time</th>
                              <th>Subject hash</th>
                              <th>Flag</th>
                              <th>Variant</th>
                              <th>Rule or reason</th>
                              <th>Release</th>
                            </tr>
                          </thead>
                          <tbody>
                            {report.recent.map((d) => (
                              <tr key={d.id + ":" + d.flag}>
                                <td>
                                  {new Date(d.recorded * 1000).toLocaleString()}
                                  <small>{d.source}</small>
                                </td>
                                <td>
                                  <code>{d.subject}</code>
                                </td>
                                <td>
                                  <code>{d.flag}</code>
                                  <small>{d.experiment}</small>
                                </td>
                                <td>{d.variant}</td>
                                <td>{d.rule ?? d.reason}</td>
                                <td>v{d.version}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </section>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </>
    )
  },
)

type EventActivity = {
  sampled: number
  rows: {
    event: string
    source: string
    events: number
    subjects: number
    attributions: number
    warned: number
    oldestVersion: number
    newestVersion: number
  }[]
}

const ProductActivity = screen(
  "ProductActivity",
  (_: { session: Session }) => {
    const resourceAttempt = 0
    const resourceResult: { data?: EventActivity; error?: string } = {}
    return { resourceAttempt, resourceResult }
  },
  (ui, { session }) => {
    const data = getResource<EventActivity>(ui, session, "activity")
    return (
      <section className="card pad stack">
        <div className="between">
          <h2>Product events</h2>
          <button onClick={data.retry}>Refresh events</button>
        </div>
        {data.error ? (
          <Alert>{data.error}</Alert>
        ) : !data.data ? (
          <p>Loading product events…</p>
        ) : data.data.sampled === 0 ? (
          <p>
            No events arrived through the product SDK in the last 72 hours. Use Event catalog to connect
            events to an experiment.
          </p>
        ) : (
          <>
            <p>
              Top 50 event and producer pairs across the last {count(data.data.sampled)} captures, limited to
              5,000 in 72 hours. Direct analytics batches go straight to the lake.
            </p>
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Event</th>
                    <th>Release</th>
                    <th>Captures</th>
                    <th>Subjects</th>
                    <th>Attributions</th>
                    <th>Warnings</th>
                  </tr>
                </thead>
                <tbody>
                  {data.data.rows.map((r) => (
                    <tr key={r.source + r.event}>
                      <td>
                        {r.event}
                        <small>{r.source}</small>
                      </td>
                      <td>
                        v{r.oldestVersion}
                        {r.newestVersion !== r.oldestVersion ? "–" + r.newestVersion : ""}
                      </td>
                      <td>{count(r.events)}</td>
                      <td>{count(r.subjects)}</td>
                      <td>{count(r.attributions)}</td>
                      <td>{count(r.warned)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <small>
              Attributions count accepted enrollments and outcomes. Warnings count captures with validation
              issues. A subject is a distinct ID at capture.
            </small>
          </>
        )}
      </section>
    )
  },
)
