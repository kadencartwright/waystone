import { screen } from "./screen"
import type { FormEvent } from "./jsx-runtime"
import { Plus } from "./icons"
import pilot from "../../examples/share.json"
import type { Config, Experiment } from "../core/types.js"
import { validateConfig } from "../core/validation.js"
import { metricsFor, isNumeric, type EventRule, type Measurement } from "../core/measurement.js"
import { request, getResource, type Session } from "./api"
import { Alert, Heading, Modal, pretty, errorText, ResourceState } from "./ui"

type Props = {
  config: Config
  session: Session
  update: (config: Config) => void
  admin: boolean
  readOnly: boolean
}
type Edit = { ref?: string; study?: Experiment }
type Delivery = {
  connected: boolean
  delivered: number
  lanes: { lane: string; pending: number; oldest: number; stopped: number; lastError: number | null }[]
}
type Activity = {
  occurred: number
  event: string
  source: string
  version: number
  decisions: { key: string; variant: string; version: number; verified: boolean }[]
  warnings: string[]
  accepted: string[]
}

const DeliveryPanel = screen(
  "DeliveryPanel",
  (_: { session: Session }) => {
    const resourceAttempt = 0
    const resourceResult: { data?: Delivery; error?: string } = {}
    const busy = false
    const notice = ""
    const error = ""
    return { resourceAttempt, resourceResult, busy, notice, error }
  },
  (ui, { session }) => {
    const status = getResource<Delivery>(ui, session, "exports")
    const [busy, setBusy] = ui.bind("busy")
    const [notice, setNotice] = ui.bind("notice")
    const [error, setError] = ui.bind("error")
    async function drain(op: string) {
      setNotice("")
      setError("")
      setBusy(true)
      try {
        const result = await request<Delivery>(session, "exports", { op }, undefined, "POST")
        setNotice(`Delivered ${result.delivered} rows.`)
        status.retry()
      } catch (e) {
        setError(errorText(e))
      } finally {
        setBusy(false)
      }
    }
    return (
      <section className="card pad stack">
        <div className="between">
          <h2>Lake delivery</h2>
          <button onClick={status.retry}>Refresh</button>
        </div>
        {!status.data ? (
          <ResourceState {...status} />
        ) : (
          <>
            <p>
              {status.data.connected
                ? "Connected to the ingestion Worker."
                : "No bridge configured. Captures and release records stay queued in D1."}
            </p>
            {status.data.lanes.length === 0 ? (
              <small>Queue empty</small>
            ) : (
              status.data.lanes.map((l) => (
                <div key={l.lane}>
                  <strong>{l.lane === "facts" ? "Experiment and release records" : "Product events"}</strong>
                  <p>
                    {l.pending} queued · {l.stopped} stopped · oldest{" "}
                    {new Date(1000 * l.oldest).toLocaleString()}
                  </p>
                  {l.lastError !== null && (
                    <small>Delivery error {l.lastError || "· connection failed"}</small>
                  )}
                </div>
              ))
            )}
            {status.data.connected && (
              <div className="wrap">
                <button disabled={busy} onClick={() => drain("flush")}>
                  Send ready rows
                </button>
                <button disabled={busy} onClick={() => drain("retry")}>
                  Retry failed rows
                </button>
              </div>
            )}
          </>
        )}
        {notice && <Alert success>{notice}</Alert>}
        {error && <Alert>{error}</Alert>}
      </section>
    )
  },
)

const ActivityPanel = screen(
  "ActivityPanel",
  (_: { session: Session }) => ({ events: undefined as Activity[] | undefined, error: "", busy: false }),
  (ui, { session }) => {
    const [events, setEvents] = ui.bind("events")
    const [error, setError] = ui.bind("error")
    const [busy, setBusy] = ui.bind("busy")
    async function search(e: FormEvent<HTMLFormElement>) {
      e.preventDefault()
      const id = new FormData(e.currentTarget).get("id")
      setError("")
      setEvents(undefined)
      setBusy(true)
      try {
        const response = await request<{ events: Activity[] }>(session, "journey", { id }, undefined, "POST")
        setEvents(response.events)
      } catch (err) {
        setError(errorText(err))
      } finally {
        setBusy(false)
      }
    }
    return (
      <section className="card pad stack">
        <h2>Recent activity</h2>
        <p>
          Look up the last 100 product events received through this environment in 72 hours. Each distinct ID
          has its own history.
        </p>
        <form onSubmit={search} className="inline bottom">
          <label className="grow">
            Distinct ID
            <input
              name="id"
              autoComplete="off"
              required
              disabled={busy}
              onChange={() => setEvents(undefined)}
            />
          </label>
          <button disabled={busy}>Look up</button>
        </form>
        {error && <Alert>{error}</Alert>}
        {events?.length === 0 && <p>No matching events in the last 72 hours.</p>}
        {events?.map((r, i) => (
          <div key={i} className="stack">
            <div>
              <small>
                {new Date(r.occurred).toLocaleString()} · {r.source} · validated against v{r.version}
              </small>
              <h3>{r.event}</h3>
              {r.decisions.map((d) => (
                <p key={d.key}>
                  {d.key} → {d.variant} · served v{d.version} · {d.verified ? "verified" : "unverified"}
                </p>
              ))}
              {r.accepted.map((s) => (
                <span className="badge" key={s}>
                  {s}
                </span>
              ))}
            </div>
            {r.warnings.map((w) => (
              <Alert key={w}>{w}</Alert>
            ))}
          </div>
        ))}
      </section>
    )
  },
)

export const Events = screen(
  "Events",
  (_: Props) => ({ edit: undefined as Edit | undefined, error: "" }),
  (ui, { session, config, update, admin, readOnly }) => {
    const [edit, setEdit] = ui.bind("edit")
    const [error, setError] = ui.bind("error")
    const events = config.events ?? {}
    const study = edit?.study
    const rule = edit?.ref ? events[edit.ref] : undefined
    const studies = config.flags.flatMap((f) => (f.experiment ? [f.experiment] : []))
    function open(next?: Edit) {
      setError("")
      setEdit(next)
    }
    function apply(build: () => Config) {
      try {
        update(validateConfig(build()))
        open()
      } catch (err) {
        setError(errorText(err))
      }
    }
    function load() {
      apply(() => {
        if (
          config.flags.some((f) => f.key === pilot.flags[0].key) ||
          Object.hasOwn(config.segments, "plus-members") ||
          Object.keys(pilot.events).some((k) => Object.hasOwn(events, k))
        )
          throw Error("A sharing pilot flag, segment or event definition already exists.")
        return {
          ...config,
          flags: [...config.flags, ...(structuredClone(pilot.flags) as Config["flags"])],
          segments: { ...config.segments, ...pilot.segments } as Config["segments"],
          events: { ...events, ...pilot.events } as Config["events"],
        }
      })
    }
    function bind(measurement?: Measurement) {
      apply(() => ({
        ...config,
        flags: config.flags.map((f) => {
          if (!study || f.experiment !== study) return f
          const next = { ...study }
          if (measurement) next.measurement = measurement
          else delete next.measurement
          return { ...f, experiment: next }
        }),
      }))
    }
    function save(e: FormEvent<HTMLFormElement>) {
      e.preventDefault()
      const form = new FormData(e.currentTarget)
      const field = (name: string) => String(form.get(name) ?? "").trim()
      if (study) {
        bind({
          exposure: field("exposure"),
          ...(field("activation") && { activation: field("activation") }),
          latenessMinutes: Number(field("late")),
          outcomes: Object.fromEntries(metricsFor(study).map((m) => [m.key, field("outcome-" + m.key)])),
        })
        return
      }
      apply(() => {
        const ref = field("key")
        if (!edit?.ref && Object.hasOwn(events, ref)) throw Error("Choose a unique definition key.")
        const next: EventRule = { event: field("event"), source: field("source") as EventRule["source"] }
        if (field("where")) next.where = JSON.parse(field("where"))
        if (field("value")) next.valueProperty = field("value")
        if (field("id")) next.idProperty = field("id")
        return { ...config, events: { ...events, [ref]: next } }
      })
    }
    const select = (label: string, name: string, value?: string, numeric = false) => (
      <label key={name}>
        {label}
        <select name={name} defaultValue={value ?? ""} required={name !== "activation"}>
          <option value="">
            {name === "activation" ? "Start the window at exposure" : "Choose a definition"}
          </option>
          {Object.entries(events)
            .filter(([, r]) => !!r.valueProperty === numeric)
            .map(([k, r]) => (
              <option key={k} value={k}>
                {k} · {r.source}
              </option>
            ))}
        </select>
      </label>
    )
    return (
      <div className="stack">
        <Heading
          title="Event catalog"
          subtitle="Define what counts as an exposure or outcome, then publish those rules with the flag."
        >
          {!readOnly && (
            <button className="primary" onClick={() => open({})}>
              <Plus />
              New definition
            </button>
          )}
        </Heading>
        {error && !edit && <Alert>{error}</Alert>}
        {Object.keys(events).length === 0 ? (
          <section className="card pad stack">
            <h2>Start with Share and Unlock</h2>
            <p>
              Test two defaults for a sharing option. Count enabled views, successful links and failures over
              24 hours. The example adds three definitions, a segment and one experiment to your draft.
            </p>
            {!readOnly && (
              <button className="start" onClick={load}>
                Load sharing pilot
              </button>
            )}
          </section>
        ) : (
          Object.entries(events).map(([ref, r]) => (
            <section className="card pad stack" key={ref}>
              <div className="between">
                <div className="grow">
                  <div className="eyebrow">{ref}</div>
                  <h2>{r.event}</h2>
                </div>
                {!readOnly && (
                  <button aria-label={"Edit " + ref} onClick={() => open({ ref })}>
                    Edit
                  </button>
                )}
              </div>
              <div>
                <span className="badge">{r.source === "either" ? "Server or browser" : r.source}</span>
                {Object.entries(r.where ?? {}).map(([k, v]) => (
                  <span key={k} className="badge mono">
                    {k} = {JSON.stringify(v)}
                  </span>
                ))}
                {r.valueProperty && (
                  <p>
                    Value from {r.valueProperty} · deduplicate by {r.idProperty ?? "event ID"}
                  </p>
                )}
              </div>
            </section>
          ))
        )}
        <section className="card pad stack">
          <h2>Experiment measurement</h2>
          <p>
            Published designs lock their definitions. Use a new experiment ID when changing a running study.
          </p>
          {!studies.length && <p>Create an experiment to connect its metrics here.</p>}
          {studies.map((s) => (
            <div key={s.id} className="between">
              <div className="grow">
                <h3>{s.id}</h3>
                {s.measurement ? (
                  <>
                    <p>Exposure · {s.measurement.exposure}</p>
                    {s.measurement.activation && <p>Activation · {s.measurement.activation}</p>}
                    {metricsFor(s).map((m) => (
                      <p key={m.key}>
                        {m.key} · {s.measurement!.outcomes[m.key]}
                      </p>
                    ))}
                    <small>
                      {s.windowHours}h window + {s.measurement.latenessMinutes ?? 0} min grace
                    </small>
                  </>
                ) : (
                  <p>Manual measurement</p>
                )}
              </div>
              {!readOnly && <button onClick={() => open({ study: s })}>Map events</button>}
            </div>
          ))}
        </section>
        {admin && (
          <>
            <DeliveryPanel session={session} />
            <ActivityPanel session={session} />
          </>
        )}
        {edit && (
          <Modal
            title={study ? "Map events to " + study.id : rule ? "Edit definition" : "New definition"}
            close={() => open()}
          >
            <form className="modal-body stack" onSubmit={save}>
              {study ? (
                <>
                  {select("Exposure", "exposure", study.measurement?.exposure)}
                  {select("Activation (optional)", "activation", study.measurement?.activation)}
                  <small>
                    With activation, only units activating within {study.windowHours} hours of exposure enter
                    the report. Their outcome window then runs for {study.windowHours} hours. Choose a trigger
                    unaffected by the variant.
                  </small>
                  {metricsFor(study).map((m) =>
                    select(m.key, "outcome-" + m.key, study.measurement?.outcomes[m.key], isNumeric(m)),
                  )}
                  <label>
                    Allow late outcomes for (minutes)
                    <input
                      type="number"
                      min="0"
                      max="1440"
                      name="late"
                      defaultValue={study.measurement?.latenessMinutes ?? 0}
                      required
                    />
                  </label>
                  <p>
                    Enrollment requires a verified rendered decision. Reports wait for the full window and
                    grace period.
                  </p>
                  {study.measurement && (
                    <button type="button" onClick={() => bind()}>
                      Use manual measurement
                    </button>
                  )}
                </>
              ) : (
                <>
                  <label>
                    Definition key
                    <input
                      name="key"
                      required
                      defaultValue={edit.ref}
                      readOnly={!!edit.ref}
                      placeholder="order-placed-v1"
                    />
                  </label>
                  <label>
                    Event name
                    <input required name="event" defaultValue={rule?.event} placeholder="Order placed" />
                  </label>
                  <label>
                    Producer
                    <select name="source" defaultValue={rule?.source ?? "server"}>
                      <option value="server">Server</option>
                      <option value="browser">Browser</option>
                      <option value="either">Server or browser</option>
                    </select>
                  </label>
                  <label>
                    Required properties (JSON)
                    <textarea
                      name="where"
                      defaultValue={rule?.where ? pretty(rule.where) : ""}
                      placeholder='{"succeeded":true}'
                    />
                  </label>
                  <p>
                    Match every listed property exactly. For numeric outcomes, choose a value property and
                    optionally a business ID for deduplication.
                  </p>
                  <div className="columns">
                    <label>
                      Value property
                      <input name="value" defaultValue={rule?.valueProperty} />
                    </label>
                    <label>
                      Business ID property
                      <input name="id" defaultValue={rule?.idProperty} />
                    </label>
                  </div>
                  {edit.ref && (
                    <button
                      className="danger"
                      type="button"
                      onClick={() =>
                        apply(() => {
                          const rest = { ...events }
                          delete rest[edit.ref!]
                          return { ...config, events: rest }
                        })
                      }
                    >
                      Remove definition
                    </button>
                  )}
                </>
              )}
              {error && <Alert>{error}</Alert>}
              <button className="primary">Save to draft</button>
            </form>
          </Modal>
        )}
      </div>
    )
  },
)
