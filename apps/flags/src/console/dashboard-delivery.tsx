import { Bell } from "lucide-react"
import { useState } from "react"
import {
  comparisons,
  evaluateAlert,
  frequencies,
  reductions,
  subscribable,
  type AlertRule,
  type Subscription,
  type Subscriptions,
} from "../core/dashboardDelivery"
import type { Result } from "../core/studio"
import { request, useResource, type Session } from "./api"
import { post, useAction, type Board } from "./studio-ui"
import { Alert, Modal } from "./ui"
import "./dashboard-delivery.css"

type Props = { session: Session; board: Board }
type View = "Summary" | "Alert" | "Manage"

export function DashboardDelivery(props: Props) {
  const [open, show] = useState(false)
  return (
    <>
      <button type="button" onClick={() => show(true)}>
        <Bell />
        Subscribe
      </button>
      {open && (
        <DeliveryDialog
          key={props.board.name + "@" + props.board.version}
          {...props}
          close={() => show(false)}
        />
      )}
    </>
  )
}

function DeliveryDialog({ session, board, close }: Props & { close: () => void }) {
  const available = board.tiles
    .map((tile, index) => ({ tile, index }))
    .filter(({ tile }) => subscribable(tile))
  const { data, error: loadingError, retry } = useResource<Subscriptions>(session, "subscriptions")
  const { busy, error, run } = useAction()
  const [view, setView] = useState<View>("Summary")
  const [tiles, select] = useState(() => available.map((t) => t.index))
  const [index, setIndex] = useState(available[0]?.index)
  const [column, setColumn] = useState("value")
  const [comparison, setComparison] = useState<AlertRule["comparison"]>("above")
  const [reduction, setReduction] = useState<AlertRule["reduction"]>("last")
  const [threshold, setThreshold] = useState("0")
  const [sample, setSample] = useState<Result>()
  const [destination, setDestination] = useState("")
  const [frequency, setFrequency] = useState<Subscription["frequency"]>("day")
  const [start, setStart] = useState("")
  const [confirmation, confirm] = useState("")
  const [notice, showNotice] = useState("")
  const list = data?.subscriptions.filter((s) => s.dashboard === board.name)
  const rule = { column, comparison, reduction, threshold: Number(threshold) }
  const alert = view === "Alert"
  const change = (body: Record<string, unknown>, notice: string) =>
    void run(async () => {
      showNotice("")
      await request(session, "subscriptions", body, undefined, "POST")
      confirm("")
      setView("Manage")
      showNotice(notice)
      retry()
    })
  const tileName = (index: number) => board.tiles[index]?.title || board.tiles[index]?.name
  return (
    <Modal
      wide
      title="Subscriptions and alerts"
      label={board.title + " · v" + board.version}
      close={() => !busy && close()}
    >
      <div className="delivery stack modal-body">
        <div className="studio-segment">
          {(["Summary", "Alert", "Manage"] as const).map((key) => (
            <button
              key={key}
              type="button"
              disabled={busy}
              aria-pressed={view === key}
              onClick={() => {
                setView(key)
                showNotice("")
                confirm("")
              }}
            >
              {key}
              {key === "Manage" && list ? " (" + list.length + ")" : ""}
            </button>
          ))}
        </div>
        {error && <Alert>{error}</Alert>}
        {notice && <Alert success>{notice}</Alert>}
        {loadingError ? (
          <Alert>
            {loadingError}{" "}
            <button type="button" onClick={retry}>
              Retry
            </button>
          </Alert>
        ) : !data ? (
          <p>Loading subscriptions…</p>
        ) : view === "Manage" ? (
          <>
            {!list?.length && <p>No schedules for this dashboard.</p>}
            {list?.map((s) => (
              <section key={s.id} className="delivery-schedule">
                <strong>
                  {s.alert ? "Alert" : "Summary"} · {s.destination} · {frequencies[s.frequency]} · v
                  {s.version}
                </strong>
                <p>
                  {s.version !== board.version
                    ? "Revision changed. Create a new schedule."
                    : s.alert
                      ? tileName(s.tiles[0]) +
                        " · " +
                        reductions[s.alert.reduction] +
                        " of " +
                        s.alert.column +
                        " · " +
                        comparisons[s.alert.comparison] +
                        " " +
                        s.alert.threshold
                      : s.tiles.map(tileName).join(", ")}
                </p>
                <p>
                  {s.paused && s.status !== "Paused" && "Paused · "}
                  {s.status}
                  {s.lastValue !== undefined && " · last value " + s.lastValue}
                  {s.checked && (
                    <>
                      <br />
                      Checked {new Date(s.checked * 1000).toLocaleString()}
                    </>
                  )}
                  {s.sent && (
                    <>
                      <br />
                      Sent {new Date(s.sent * 1000).toLocaleString()}
                    </>
                  )}
                  {s.next && (
                    <>
                      <br />
                      Next check {new Date(s.next * 1000).toLocaleString()}
                    </>
                  )}
                </p>
                <div className="inline studio-wrap">
                  {confirmation === s.id ? (
                    <>
                      <button type="button" disabled={busy} onClick={() => confirm("")}>
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="danger"
                        disabled={busy}
                        onClick={() => change({ action: "remove", id: s.id }, "Schedule removed.")}
                      >
                        Confirm removal
                      </button>
                    </>
                  ) : (
                    <>
                      {(!s.paused || s.version === board.version) && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            change(
                              { action: s.paused ? "resume" : "pause", id: s.id },
                              s.paused ? "Schedule resumed." : "Schedule paused.",
                            )
                          }
                        >
                          {s.paused ? "Resume" : "Pause"}
                        </button>
                      )}
                      <button type="button" className="ghost" disabled={busy} onClick={() => confirm(s.id)}>
                        Remove
                      </button>
                    </>
                  )}
                </div>
              </section>
            ))}
          </>
        ) : !data.destinations.length ? (
          <Alert>
            Ask the deployment owner to configure an approved Slack, email relay or webhook destination for{" "}
            {session.env} in WAYSTONE_DELIVERY and WEBHOOK_HOSTS.
          </Alert>
        ) : board.archived || !available.length ? (
          <p>Choose an active dashboard with a local report.</p>
        ) : (
          <form
            className="stack"
            onSubmit={(event) => {
              event.preventDefault()
              change(
                {
                  action: "create",
                  dashboard: board.name,
                  version: board.version,
                  frequency,
                  destination,
                  start: start ? Date.parse(start + "Z") / 1000 : undefined,
                  tiles: alert ? [index] : tiles,
                  alert: alert ? rule : undefined,
                },
                alert ? "Alert scheduled." : "Summary scheduled.",
              )
            }}
          >
            <fieldset disabled={busy} className="stack">
              {alert ? (
                <>
                  <label>
                    Report
                    <select
                      value={index}
                      onChange={(e) => {
                        setIndex(Number(e.target.value))
                        setSample(undefined)
                      }}
                    >
                      {available.map(({ index }) => (
                        <option key={index} value={index}>
                          {tileName(index)}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="studio-fields">
                    <label>
                      Numeric column
                      <input
                        required
                        maxLength={128}
                        value={column}
                        list="delivery-columns"
                        onChange={(e) => setColumn(e.target.value)}
                      />
                      <datalist id="delivery-columns">
                        {sample?.columns.map((name) => (
                          <option key={name} value={name} />
                        ))}
                      </datalist>
                    </label>
                    <label>
                      Aggregation
                      <select
                        value={reduction}
                        onChange={(e) => setReduction(e.target.value as AlertRule["reduction"])}
                      >
                        {Object.entries(reductions).map(([key, label]) => (
                          <option key={key} value={key}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                  <div className="studio-fields">
                    <label>
                      Condition
                      <select
                        value={comparison}
                        onChange={(e) => {
                          const next = e.target.value as AlertRule["comparison"]
                          setComparison(next)
                          setThreshold(
                            next === "anomaly" ? "3" : next === "above" || next === "below" ? "0" : "10",
                          )
                        }}
                      >
                        {Object.entries(comparisons).map(([key, label]) => (
                          <option key={key} value={key}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      Threshold
                      <input
                        required
                        type="number"
                        step="any"
                        value={threshold}
                        onChange={(e) => setThreshold(e.target.value)}
                      />
                    </label>
                  </div>
                  <p>
                    Notify once when the condition becomes true. A normal reading resets the alert.{" "}
                    {comparison === "anomaly"
                      ? "Uses the previous 5–12 readings."
                      : comparison === "up" || comparison === "down"
                        ? "Compares with the previous reading. A zero baseline skips the comparison."
                        : ""}
                  </p>
                  <div className="inline studio-wrap">
                    <button
                      type="button"
                      onClick={() =>
                        void run(async () => {
                          setSample(undefined)
                          setSample(
                            await post<Result>(session, {
                              op: "tile",
                              dashboard: board.name,
                              version: board.version,
                              index,
                              refresh: true,
                            }),
                          )
                        })
                      }
                    >
                      Check current value
                    </button>
                    {sample && <Sample result={sample} rule={rule} />}
                  </div>
                </>
              ) : (
                <>
                  <p>
                    Send each selected report’s title and up to three numbers from its last row. Reports
                    without numbers show a row count.
                  </p>
                  <div className="delivery-reports">
                    {available.map(({ index }) => (
                      <label key={index}>
                        <input
                          type="checkbox"
                          checked={tiles.includes(index)}
                          onChange={(e) =>
                            select(e.target.checked ? [...tiles, index] : tiles.filter((i) => i !== index))
                          }
                        />
                        {tileName(index)}
                      </label>
                    ))}
                  </div>
                </>
              )}
              <label>
                Destination
                <select required value={destination} onChange={(e) => setDestination(e.target.value)}>
                  <option value="">Choose an approved destination</option>
                  {data.destinations.map(({ name, kind }) => (
                    <option key={name} value={name}>
                      {name} · {kind === "email" ? "Email relay" : kind}
                    </option>
                  ))}
                </select>
              </label>
              <div className="studio-fields">
                <label>
                  Frequency
                  <select
                    value={frequency}
                    onChange={(e) => setFrequency(e.target.value as Subscription["frequency"])}
                  >
                    {Object.entries(frequencies).map(([key, label]) => (
                      <option key={key} value={key}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  First check (UTC, optional)
                  <input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} />
                </label>
              </div>
              <p>
                Leave the time blank to start on the next cron run. Uses saved filters and defaults. Saving a
                new revision stops this schedule. Unsupported dashboard filters pause delivery.
              </p>
              <button className="primary" type="submit" disabled={!alert && !tiles.length}>
                {alert ? "Create alert" : "Schedule summary"}
              </button>
            </fieldset>
          </form>
        )}
      </div>
    </Modal>
  )
}

function Sample({ result, rule }: { result: Result; rule: AlertRule }) {
  if (result.ignored?.length)
    return (
      <span role="status">
        This report ignores {result.ignored.join(", ")}. Remove these dashboard filters before subscribing.
      </span>
    )
  try {
    const { value } = evaluateAlert(rule, result, { history: [], firing: false })
    return <span role="status">Current value · {value}</span>
  } catch {
    return (
      <span role="status">
        Select a numeric column from a complete report. Columns · {result.columns.join(", ")}
      </span>
    )
  }
}
