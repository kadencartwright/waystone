import { screen } from "./screen"
import type { FormEvent } from "./jsx-runtime"
import { Calculator, GitCompareArrows, ListPlus, Plus, RefreshCw, Search, Snowflake, Users } from "./icons"
import { validateConfig } from "../core/engine.js"
import { gatesFor } from "../core/measurement.js"
import type { Config, Experiment, Metric } from "../core/types.js"
import { request, getResource, type Session } from "./api"
import { Alert, Heading, Modal, ResourceState, count, errorText, percent } from "./ui"
import "./audiences.css"

type Audience = {
  key: string
  ref: string
  kind: "static" | "rolling" | "frozen"
  minCount: number | null
  windowHours: number | null
  event: string | null
  source: string | null
  members: number
  ready: boolean
  expiresAt: string
}
type Listing = { audiences: Audience[]; sampleSize: number }
type Report = {
  version: number
  total: number
  affected: number
  eligible?: number
  flags: { key: string; changed: number; entering: number; leaving: number }[]
  baselines?: {
    subjects: number
    windowHours: number
    dailyEligible: number
    means: Record<string, number>
  } | null
  plan?: { perArm: number; total: number; power: number } | null
  daysAtSampleRate?: number | null
}
type Props = { session: Session; config: Config; admin: boolean; update: (config: Config) => void }
type Rates = Record<string, { control?: number; treatment: number }>
const post = <T,>(session: Session, body: unknown) =>
  request<T>(session, "audiences", body, undefined, "POST")

const NewAudience = screen(
  "NewAudience",
  ({
    source,
  }: Pick<Props, "session" | "config"> & {
    source?: Audience
    close: () => void
    created: (ref: string) => void
  }) => ({ kind: source ? "frozen" : "rolling", busy: false, error: "" }),
  (ui, { session, config, source, close, created }) => {
    const [kind, setKind] = ui.bind("kind")
    const [busy, setBusy] = ui.bind("busy")
    const [error, setError] = ui.bind("error")
    async function submit(e: FormEvent<HTMLFormElement>) {
      e.preventDefault()
      const form = new FormData(e.currentTarget)
      const members = String(form.get("members") ?? "")
        .split(/\r?\n/)
        .map((x) => x.trim())
        .filter(Boolean)
      if (kind === "static" && !members.length) return setError("Supply at least one user ID.")
      const rule =
        kind === "rolling"
          ? {
              event: form.get("event"),
              minCount: Number(form.get("minCount")),
              windowHours: Number(form.get("windowHours")),
            }
          : kind === "static"
            ? { members }
            : { source: source!.ref }
      setBusy(true)
      try {
        const result = await post<{ ref: string }>(session, {
          op: "create",
          kind,
          key: form.get("key"),
          ttlDays: Number(form.get("ttlDays")),
          ...rule,
        })
        created(result.ref)
      } catch (err) {
        setError(errorText(err))
        setBusy(false)
      }
    }
    return (
      <Modal
        title={source ? "Freeze audience" : "New audience"}
        close={() => {
          if (!busy) close()
        }}
        label={session.env}
      >
        <form onSubmit={submit}>
          <div className="modal-body stack">
            {source ? (
              <p>
                Copy current members of <strong>{source.ref}</strong> into a new version. Its membership stays
                fixed until expiry.
              </p>
            ) : (
              <label>
                Membership
                <select value={kind} onChange={(e) => setKind(e.target.value)}>
                  <option value="rolling">Rolling event count</option>
                  <option value="static">Static user list</option>
                </select>
              </label>
            )}
            <div className="columns">
              <label>
                Audience key
                <input
                  name="key"
                  required
                  pattern={"[a-z][a-z0-9_\\-]{0,47}"}
                  maxLength={48}
                  placeholder="active-readers"
                  defaultValue={source?.key}
                  autoComplete="off"
                  title="Start with a lowercase letter. Use lowercase letters, digits, hyphens and underscores."
                />
              </label>
              <label>
                Lifetime (days)
                <input name="ttlDays" required type="number" min={1} max={365} defaultValue={90} />
              </label>
            </div>
            {kind === "rolling" && (
              <>
                <label>
                  Event name
                  <input
                    required
                    name="event"
                    list="audience-events"
                    maxLength={200}
                    placeholder="article_opened"
                    autoComplete="off"
                  />
                </label>
                <datalist id="audience-events">
                  {[
                    ...new Set(
                      Object.values(config.events ?? {})
                        .filter((rule) => rule.source !== "browser")
                        .map((rule) => rule.event),
                    ),
                  ].map((name) => (
                    <option value={name} key={name} />
                  ))}
                </datalist>
                <div className="columns">
                  <label>
                    Minimum events
                    <input required type="number" name="minCount" min={1} max={1000} defaultValue={3} />
                  </label>
                  <label>
                    Window (hours)
                    <input required type="number" name="windowHours" min={1} max={2160} defaultValue={168} />
                  </label>
                </div>
                <small>
                  Counts start at creation. Only server captures with this exact event name count. Freeze the
                  audience before using it in an experiment.
                </small>
              </>
            )}
            {kind === "static" && (
              <label>
                User IDs
                <textarea
                  name="members"
                  rows={5}
                  required
                  maxLength={260000}
                  spellCheck={false}
                  autoComplete="off"
                  placeholder="One opaque user ID per line"
                />
                <small>
                  Up to 1,000 IDs. Membership is stored as keyed hashes. Keep personal details out of this
                  list.
                </small>
              </label>
            )}
            <small>Reusing a key creates another version. Existing targeting stays pinned.</small>
            {error && <Alert>{error}</Alert>}
          </div>
          <footer>
            <button type="button" disabled={busy} onClick={close}>
              Cancel
            </button>
            <button className="primary" disabled={busy}>
              {source ? "Create snapshot" : "Create audience"}
            </button>
          </footer>
        </form>
      </Modal>
    )
  },
)

function unit(m: Metric) {
  return m.aggregation === "sum" || m.aggregation === "average"
    ? { scale: 1, min: m.min ?? 0, max: m.max, label: m.currency ?? "mean" }
    : { scale: 100, min: 0, max: 100, label: "%" }
}

const Traffic = screen(
  "Traffic",
  (_: { study: Experiment; report: Report; busy: boolean; calculate: (rates: Rates) => void }) => ({
    edited: false,
  }),
  (ui, { study, report, busy, calculate }) => {
    const [edited, setEdited] = ui.bind("edited")
    const metrics = gatesFor(study)
    const { baselines, plan } = report
    ui.observe("reset-edits", () => setEdited(false), [report])
    return (
      <form
        className="stack audience-traffic"
        onChange={() => setEdited(true)}
        onSubmit={(e) => {
          e.preventDefault()
          const form = new FormData(e.currentTarget)
          calculate(
            Object.fromEntries(
              metrics.map((m, i) => [
                m.key,
                {
                  control: form.get("c" + i) === "" ? undefined : Number(form.get("c" + i)) / unit(m).scale,
                  treatment: Number(form.get("t" + i)) / unit(m).scale,
                },
              ]),
            ),
          )
        }}
      >
        <div>
          <h3>Plan sample size</h3>
          {baselines ? (
            <small>
              Control defaults use {count(baselines.subjects)} mature sampled users and a{" "}
              {baselines.windowHours}-hour outcome window. Enter an override or leave it blank to use the
              observed rate.
            </small>
          ) : (
            <small>
              No supported, complete event windows in this sample. Supply both assumptions to estimate traffic
              at 80% power.
            </small>
          )}
        </div>
        {metrics.map((m, i) => {
          const { min, max, scale, label } = unit(m)
          const baseline = baselines?.means[m.key]
          return (
            <div className="triple" key={m.key}>
              <div>
                <strong>{m.key}</strong>
                <small>
                  {i ? "Guardrail" : "Primary"} · {m.direction}
                </small>
              </div>
              <label>
                Control ({label})
                <input
                  aria-label={m.key + " control"}
                  name={"c" + i}
                  type="number"
                  required={baseline === undefined}
                  min={min}
                  max={max}
                  step="any"
                  placeholder={baseline === undefined ? "" : String(Number((baseline * scale).toFixed(4)))}
                />
              </label>
              <label>
                Challenger ({label})
                <input
                  aria-label={m.key + " challenger"}
                  required
                  name={"t" + i}
                  type="number"
                  min={min}
                  max={max}
                  step="any"
                />
              </label>
            </div>
          )
        })}
        <button className="start" disabled={busy}>
          <Calculator />
          Estimate traffic
        </button>
        {!edited && plan === null && (
          <Alert>
            These assumptions do not clear the primary goal and all guardrails by enough to estimate traffic.
          </Alert>
        )}
        {!edited && plan && (
          <div className="audience-estimate">
            <h3>{count(plan.perArm)} mature units per arm</h3>
            <p>
              Allow about {count(plan.total)} eligible units at this split for {percent(plan.power)} power.
            </p>
            {report.daysAtSampleRate != null && (
              <small>
                About {count(report.daysAtSampleRate)} days at the sampled rate, including the outcome window
                and grace period. Partial sampling can overstate duration.
              </small>
            )}
          </div>
        )}
      </form>
    )
  },
)

const Preview = screen(
  "Preview",
  (_: Pick<Props, "session" | "config"> & { data: Listing }) => ({
    audience: "",
    experiment: "",
    limit: "100",
    busy: false,
    error: "",
    report: undefined as Report | undefined,
  }),
  (ui, { session, config, data }) => {
    const [audience, setAudience] = ui.bind("audience")
    const [experiment, setExperiment] = ui.bind("experiment")
    const [limit, setLimit] = ui.bind("limit")
    const [busy, setBusy] = ui.bind("busy")
    const [error, setError] = ui.bind("error")
    const [report, setReport] = ui.bind("report")
    const studies = config.flags.flatMap((f) => (f.experiment ? [f.experiment] : []))
    const study = studies.find((s) => s.id === experiment)
    ui.observe(
      "preview-membership",
      () => {
        setReport(undefined)
        setError("")
      },
      [audience, experiment, limit, config, data],
    )
    async function compare(rates?: Rates) {
      setBusy(true)
      setError("")
      try {
        setReport(
          await post<Report>(session, {
            op: "preview",
            config,
            audience: audience || undefined,
            limit: Number(limit),
            experiment: experiment || undefined,
            rates,
          }),
        )
      } catch (err) {
        setError(errorText(err))
      } finally {
        setBusy(false)
      }
    }
    return (
      <section className="card pad stack">
        <div className="between audience-row">
          <h2>Release preview</h2>
          <span className="badge">{count(data.sampleSize)} sampled · last 7 days</span>
        </div>
        <p>
          {data.sampleSize
            ? "Compare this draft with the live release using opted-in server contexts. Each user counts once."
            : "No recent samples. Enable sampling on trusted server captures or plan an experiment with your own assumptions."}
        </p>
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault()
            void compare()
          }}
        >
          <div className="triple">
            <label>
              Preview audience
              <select disabled={busy} value={audience} onChange={(e) => setAudience(e.target.value)}>
                <option value="">All sampled users</option>
                {data.audiences
                  .filter((a) => a.ready)
                  .map((a) => (
                    <option key={a.ref}>{a.ref}</option>
                  ))}
              </select>
            </label>
            <label>
              Experiment
              <select disabled={busy} value={experiment} onChange={(e) => setExperiment(e.target.value)}>
                <option value="">Impact only</option>
                {studies.map((s) => (
                  <option key={s.id}>{s.id}</option>
                ))}
              </select>
            </label>
            <label>
              Sample limit
              <input
                disabled={busy}
                type="number"
                min={1}
                max={1000}
                required
                value={limit}
                onChange={(e) => setLimit(e.target.value)}
              />
            </label>
          </div>
          <button className="start" disabled={busy}>
            <GitCompareArrows />
            Compare draft
          </button>
        </form>
        {error && <Alert>{error}</Alert>}
        {report && (
          <>
            <div aria-live="polite">
              <h3>
                {report.total
                  ? count(report.affected) + " of " + count(report.total) + " sampled users affected"
                  : "No matching samples"}
              </h3>
              <small>
                Compared with v{report.version}
                {study ? " · " + count(report.eligible ?? 0) + " eligible for " + study.id : ""}
              </small>
            </div>
            {report.flags.length > 0 && (
              <div className="audience-changes">
                {report.flags.map((f) => (
                  <div key={f.key}>
                    <strong>{f.key}</strong>
                    <div>
                      <div className="audience-bar">
                        <span style={{ width: (100 * f.changed) / report.total + "%" }} />
                      </div>
                      <small>
                        {count(f.changed)} changed · {count(f.entering)} entering experiments ·{" "}
                        {count(f.leaving)} leaving
                      </small>
                    </div>
                  </div>
                ))}
              </div>
            )}
            {study && <Traffic study={study} report={report} busy={busy} calculate={compare} />}
          </>
        )}
      </section>
    )
  },
)

export const Audiences = screen(
  "Audiences",
  (_: Props) => {
    const resourceAttempt = 0
    const resourceResult: { data?: Listing; error?: string } = {}
    const modal = undefined as Audience | "new" | undefined
    const filter = ""
    const notice = undefined as { success: boolean; text: string } | undefined
    return { resourceAttempt, resourceResult, modal, filter, notice }
  },
  (ui, { session, config, admin, update }) => {
    const { data, error, retry } = getResource<Listing>(ui, session, "audiences")
    const [modal, setModal] = ui.bind("modal")
    const [filter, setFilter] = ui.bind("filter")
    const [notice, setNotice] = ui.bind("notice")
    const visible = data?.audiences.filter((a) =>
      [a.ref, a.event, a.source].join(" ").toLowerCase().includes(filter.toLowerCase().trim()),
    )
    const add = (item: Audience, key: string) => {
      try {
        if (Object.hasOwn(config.segments, key))
          throw Error("A different segment already uses " + key + ". Rename it in Configuration first.")
        update(
          validateConfig({
            ...config,
            segments: {
              ...config.segments,
              [key]: { path: "attributes.audiences", op: "contains", value: item.ref },
            },
          }),
        )
        setNotice({
          success: true,
          text: "Added " + key + " to the draft. Select this segment in a flag’s targeting rules.",
        })
      } catch (err) {
        setNotice({ success: false, text: errorText(err) })
      }
    }
    return (
      <>
        <Heading title="Audiences" subtitle="Use product behavior and imported lists to target releases.">
          <div className="inline">
            <button onClick={retry} aria-label="Refresh audiences" title="Refresh audiences">
              <RefreshCw />
            </button>
            {admin && (
              <button className="primary" onClick={() => setModal("new")}>
                <Plus />
                New audience
              </button>
            )}
          </div>
        </Heading>
        <div className="audience-page stack">
          {notice && <Alert success={notice.success}>{notice.text}</Alert>}
          {!data ? (
            <ResourceState error={error} retry={retry} />
          ) : (
            <>
              <section className="card">
                <div className="toolbar audience-row">
                  <h2>Audience versions</h2>
                  <div className="input-icon">
                    <Search />
                    <input
                      aria-label="Filter audience versions"
                      placeholder="Find a key or event"
                      value={filter}
                      onChange={(e) => setFilter(e.target.value)}
                    />
                  </div>
                </div>
                {!visible?.length && (
                  <div className="audience-empty">
                    <div className="tile large">
                      <Users />
                    </div>
                    <h3>{filter ? "No matching versions" : "No audiences yet"}</h3>
                    <p>
                      {filter
                        ? "Try another key or event name."
                        : "Import user IDs or count a server event over a rolling window. Add the version to a draft as a reusable segment."}
                    </p>
                  </div>
                )}
                {visible?.map((a) => {
                  const key = a.ref.replace("@", "-v")
                  const existing = Object.values(config.segments).some(
                    (c) =>
                      "path" in c &&
                      c.path === "attributes.audiences" &&
                      c.op === "contains" &&
                      c.value === a.ref,
                  )
                  return (
                    <article key={a.ref} aria-label={a.ref} className="audience-item">
                      <div>
                        <strong>{a.ref}</strong>
                        <small>
                          {a.kind === "rolling"
                            ? a.minCount + " × " + a.event + " in " + a.windowHours + "h"
                            : a.kind === "frozen"
                              ? "Snapshot of " + a.source
                              : "Static import"}
                        </small>
                      </div>
                      <div>
                        <span className={"badge " + (a.ready ? "Added" : "Removed")}>
                          {a.ready
                            ? count(a.members) + (a.members === 1 ? " member" : " members")
                            : "Expired"}
                        </span>
                        <small>
                          {a.ready ? "Expires " : "Expired "}
                          <time dateTime={a.expiresAt} title={a.expiresAt}>
                            {new Date(a.expiresAt).toLocaleDateString()}
                          </time>
                        </small>
                      </div>
                      {a.ready && admin && (
                        <div className="inline audience-row">
                          {a.kind === "rolling" && (
                            <button onClick={() => setModal(a)}>
                              <Snowflake />
                              Freeze
                            </button>
                          )}
                          <button disabled={existing} onClick={() => add(a, key)}>
                            <ListPlus />
                            {existing ? "In draft" : "Add segment"}
                          </button>
                        </div>
                      )}
                    </article>
                  )
                })}
              </section>
              {admin && <Preview session={session} config={config} data={data} />}
            </>
          )}
          {modal && (
            <NewAudience
              session={session}
              config={config}
              source={modal === "new" ? undefined : modal}
              close={() => setModal(undefined)}
              created={(ref) => {
                setModal(undefined)
                setFilter("")
                setNotice({ success: true, text: "Created " + ref + ". Existing flags are unchanged." })
                retry()
              }}
            />
          )}
        </div>
      </>
    )
  },
)
