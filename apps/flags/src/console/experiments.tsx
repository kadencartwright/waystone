import { Planner } from "./planner"
import { useState } from "react"
import { ChartNoAxesColumn, FlaskConical, Pencil, Plus, RefreshCw, Search } from "lucide-react"
import type { Config, Experiment, Flag, Metric } from "../core/types.js"
import type { Report } from "../core/stats.js"
import { request, useResource, type Session } from "./api"
import { Alert, Heading, Modal, ResourceState, count, percent, errorText } from "./ui"
import { Allocation } from "./flags"

const decisions = {
  control: "Control",
  collect: "Collect data",
  ship: "Ready to ship",
  reject: "Reject",
  invalid: "Invalid",
}
const pp = (n: number) =>
  (100 * n).toLocaleString(undefined, { maximumFractionDigits: 2, signDisplay: "exceptZero" })

export function MetricReport({ metric, index, report }: { metric: Metric; index: number; report: Report }) {
  const numeric = metric.aggregation === "sum" || metric.aggregation === "average" ? metric : undefined
  const amount = (value: number, signed = false) =>
    value.toLocaleString(undefined, {
      ...(numeric?.currency && { style: "currency", currency: numeric.currency, currencyDisplay: "code" }),
      maximumSignificantDigits: 6,
      signDisplay: signed ? "exceptZero" : "auto",
    })
  const value = numeric ? amount : percent
  const delta = numeric ? (v: number) => amount(v, true) : pp
  return (
    <section className="stack">
      <div>
        <h3>{metric.key}</h3>
        <small>
          {index === 0 ? "Primary" : "Guardrail"} · {metric.direction} ·{" "}
          {index === 0 ? "minimum gain" : "maximum harm"} {value(metric.threshold)} absolute
        </small>
        {numeric && (
          <small>
            Each unit contributes its {numeric.aggregation} between {amount(numeric.min ?? 0)} and{" "}
            {amount(numeric.max)}. Units without events contribute zero.
          </small>
        )}
      </div>
      <div className="table-wrap">
        <table>
          <thead>
            <tr>
              <th>Variant</th>
              <th>{numeric ? "Events" : "Conversions"}</th>
              {numeric?.aggregation === "sum" && <th>Bounded total</th>}
              <th>{numeric ? "Mean and interval" : "Rate and interval"}</th>
              <th>Difference vs control{numeric ? "" : " (pp)"}</th>
            </tr>
          </thead>
          <tbody>
            {report.arms.map((arm) => {
              const cell = arm.metrics[index]
              const point = "mean" in cell ? cell.mean : cell.rate
              return (
                <tr key={arm.variant}>
                  <td>{arm.variant}</td>
                  <td>
                    {"events" in cell ? (
                      <>
                        {count(cell.events)}
                        <small>
                          {count(cell.clipped)} of {count(arm.n)} units clipped
                        </small>
                      </>
                    ) : (
                      <>
                        {count(cell.conversions)} / {count(arm.n)}
                      </>
                    )}
                  </td>
                  {"aggregation" in cell && cell.aggregation === "sum" && <td>{amount(cell.sum)}</td>}
                  <td>
                    {point === null ? (
                      "—"
                    ) : (
                      <>
                        {value(point)}
                        <small>
                          {value(cell.lower)} to {value(cell.upper)}
                        </small>
                      </>
                    )}
                  </td>
                  <td>
                    {arm.variant === report.control || cell.delta === null ? (
                      "—"
                    ) : (
                      <>
                        {delta(cell.delta)}
                        <small>
                          {delta(cell.deltaLower)} to {delta(cell.deltaUpper)}
                        </small>
                      </>
                    )}
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </section>
  )
}

type Rollout = { version: number; flag?: string; variants: string[]; reason: string }

function Results({
  session,
  id,
  close,
  readOnly,
}: {
  session: Session
  id: string
  close: () => void
  readOnly?: boolean
}) {
  const path = `recommend/${encodeURIComponent(id)}`
  const resource = useResource<{ experiment: Experiment; pending: number; report: Report; rollout: Rollout }>(
    session,
    path,
  )
  const data = resource.data
  const [busy, setBusy] = useState(false)
  const [queued, setQueued] = useState("")
  const [error, setError] = useState("")
  async function propose(variant: string) {
    if (!data || busy || queued) return
    setBusy(true)
    setError("")
    try {
      await request(session, path, { version: data.rollout.version, variant }, undefined, "POST")
      setQueued(variant)
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={id}
      label="Experiment results"
      close={() => {
        if (!busy) close()
      }}
      wide
    >
      <div className="modal-body stack">
        {!data ? (
          <ResourceState {...resource} />
        ) : (
          <>
            <div className="triple card pad">
              <div>
                <small>Completed windows</small>
                <h2>{count(data.report.total)}</h2>
              </div>
              <div>
                <small>Pending</small>
                <h2>{count(data.pending)}</h2>
              </div>
              <div>
                <small>Allocation test</small>
                <h2>
                  {data.report.total
                    ? `p ${data.report.srm.pValue < 0.001 ? "< 0.001" : "= " + data.report.srm.pValue.toFixed(3)}`
                    : "—"}
                </h2>
              </div>
            </div>
            {data.report.srm.mismatch && (
              <Alert>
                Sample ratio mismatch. Check assignment and exposure tracking before acting on any result.
              </Alert>
            )}
            <p>
              Only units with a complete {data.experiment.windowHours}-hour window
              {data.experiment.measurement?.latenessMinutes
                ? ` plus ${data.experiment.measurement.latenessMinutes} minutes for late events`
                : ""}{" "}
              count. Each arm requires at least {count(data.experiment.minPerArm)} units. Intervals cover all
              arms and metrics simultaneously at {percent(1 - data.report.alpha)} confidence.
            </p>
            <div className="wrap">
              {data.report.arms.map((a) => (
                <div key={a.variant} className="card pad grow">
                  <div className="between">
                    <strong>{a.variant}</strong>
                    <span className={`badge ${a.decision}`}>{decisions[a.decision]}</span>
                  </div>
                  <small>
                    {count(a.n)} observed · {count(Math.round(a.expected))} expected
                  </small>
                  {a.reasons.map((reason) => (
                    <small key={reason}>{reason}</small>
                  ))}
                </div>
              ))}
            </div>
            <section className="card pad stack">
              <h3>Rollout review</h3>
              <p>{data.rollout.reason}</p>
              {queued ? (
                <Alert success>
                  Submitted {queued} for independent review in Governance. The live release is unchanged.
                </Alert>
              ) : (
                data.rollout.variants.length > 0 && (
                  <>
                    <small>
                      Approval ends this experiment and serves the selected variant to everyone matching{" "}
                      {data.rollout.flag} in v{data.rollout.version}. Unpublished edits stay separate.
                    </small>
                    {readOnly ? (
                      <small>An editor or admin can request review.</small>
                    ) : (
                      <div className="inline">
                        {data.rollout.variants.map((variant) => (
                          <button
                            className="primary"
                            key={variant}
                            disabled={busy}
                            onClick={() => void propose(variant)}
                          >
                            {variant === data.report.control ? "Propose rollback to " : "Propose shipping "}
                            {variant}
                          </button>
                        ))}
                      </div>
                    )}
                  </>
                )
              )}
              {error && <Alert>{error}</Alert>}
            </section>
            {[data.experiment.primary, ...(data.experiment.guardrails ?? [])].map((metric, i) => (
              <MetricReport key={metric.key} metric={metric} index={i} report={data.report} />
            ))}
          </>
        )}
      </div>
      <footer>
        <button
          disabled={busy}
          onClick={() => {
            setError("")
            resource.retry()
          }}
        >
          <RefreshCw />
          Refresh
        </button>
        <button className="primary" disabled={busy} onClick={close}>
          Done
        </button>
      </footer>
    </Modal>
  )
}

export function Experiments({
  session,
  config,
  published,
  edit,
  create,
  readOnly,
}: {
  session: Session
  config: Config
  published: Config
  edit: (flag: Flag) => void
  create: () => void
  readOnly?: boolean
}) {
  const [report, setReport] = useState("")
  const runs = config.flags.filter((flag) => flag.experiment)
  return (
    <>
      <Heading title="Experiments" subtitle="Compare conversions, revenue and guardrails across variants.">
        {!readOnly && (
          <button className="primary" onClick={create}>
            <Plus />
            New experiment
          </button>
        )}
      </Heading>
      <div className="stack">
        {runs.length ? (
          runs.map((f) => {
            const exp = f.experiment!
            const live = published.flags.find((v) => v.experiment?.id === exp.id)
            const changed = live && JSON.stringify(live) !== JSON.stringify(f)
            return (
              <div className="card pad stack" key={f.key}>
                <div className="between">
                  <div className="inline">
                    <span className="tile">
                      <FlaskConical />
                    </span>
                    <div>
                      <h3>{exp.id}</h3>
                      <small>{f.key}</small>
                    </div>
                  </div>
                  <span className={`badge ${live?.enabled ? "Added" : ""}`}>
                    {!live ? "Draft" : live.enabled ? "Running" : "Paused"}
                  </span>
                </div>
                {changed && (
                  <small>
                    Settings below include draft changes. Status and results reflect the published design.
                  </small>
                )}
                <div className="triple">
                  <div>
                    <small>Primary event</small>
                    <strong>{exp.primary.key}</strong>
                  </div>
                  <div>
                    <small>Conversion window</small>
                    <strong>{exp.windowHours} hours</strong>
                  </div>
                  <div>
                    <small>Variant split</small>
                    <Allocation flag={f} />
                  </div>
                </div>
                <div className="inline">
                  {!readOnly && (
                    <button onClick={() => edit(f)}>
                      <Pencil />
                      Edit
                    </button>
                  )}
                  {live && (
                    <button onClick={() => setReport(exp.id)}>
                      <ChartNoAxesColumn />
                      View results
                    </button>
                  )}
                </div>
                <Planner key={JSON.stringify([f.experiment, f.variants.map((v) => v.weight)])} flag={f} />
              </div>
            )
          })
        ) : (
          <div className="card empty">
            <span className="tile large">
              <FlaskConical />
            </span>
            <h2>No experiments yet</h2>
            {!readOnly && (
              <p>Start with a hypothesis, choose a primary event and set limits for any guardrail metrics.</p>
            )}
          </div>
        )}
        <form
          className="card pad stack"
          onSubmit={(e) => {
            e.preventDefault()
            setReport(String(new FormData(e.currentTarget).get("id")))
          }}
        >
          <h3>Look up a previous experiment</h3>
          <div className="inline">
            <input
              name="id"
              required
              pattern="[A-Za-z0-9][A-Za-z0-9._\-]{0,95}"
              aria-label="Published experiment ID"
              placeholder="Published experiment ID"
            />
            <button>
              <Search />
              View results
            </button>
          </div>
        </form>
      </div>
      {report && <Results id={report} session={session} close={() => setReport("")} readOnly={readOnly} />}
    </>
  )
}
