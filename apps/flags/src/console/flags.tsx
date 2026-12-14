import { screen } from "./screen"
import { Impact } from "./impact"
import {
  ArrowRight,
  Braces,
  ChevronRight,
  Flag as FlagIcon,
  FlaskConical,
  ListFilter,
  Play,
  Plus,
  Search,
  Sparkles,
} from "./icons"
import { evaluate, validateContext } from "../core/engine.js"
import { sampleContext } from "../core/sample.js"
import type { Config, Decision, Flag } from "../core/types.js"
import { Alert, Heading, Toggle, errorText, percent, pretty } from "./ui"

function kind(flag: Flag) {
  if (flag.experiment) return "Experiment"
  if (flag.variables) return "Multivariate"
  if (flag.variants.every((v) => typeof v.value === "boolean")) return "Boolean"
  return flag.variants.length > 1 ? "Multivariate" : "Payload"
}

export function Allocation({ flag }: { flag: Flag }) {
  return (
    <div className="allocation">
      <svg viewBox="0 0 10000 6" preserveAspectRatio="none" className="track" aria-hidden="true">
        {flag.variants.map((v, i) => (
          <rect
            key={v.key}
            x={flag.variants.slice(0, i).reduce((total, prev) => total + prev.weight, 0)}
            width={v.weight}
            height="6"
            fill="currentColor"
          >
            <title>{v.key}</title>
          </rect>
        ))}
      </svg>
      <small>{flag.variants.map((v) => percent(v.weight / 10000)).join(" / ")}</small>
    </div>
  )
}

export const Flags = screen(
  "Flags",
  (_: {
    config: Config
    update: (c: Config) => void
    edit: (f: Flag) => void
    create: () => void
    sample?: () => void
    readOnly?: boolean
  }) => ({ query: "", filter: "All flags" }),
  (ui, { config, update, edit, create, sample, readOnly }) => {
    const [query, search] = ui.bind("query")
    const [filter, select] = ui.bind("filter")
    const flags = config.flags.filter(
      (f) =>
        `${f.key} ${f.description ?? ""} ${f.experiment?.id ?? ""} ${f.variables?.map((v) => v.key).join(" ") ?? ""} ${f.variants.map((v) => v.name ?? v.key).join(" ")}`
          .toLowerCase()
          .includes(query.trim().toLowerCase()) &&
        (filter === "All flags" || (filter === "Enabled" ? f.enabled : !f.enabled)),
    )
    return (
      <>
        <Heading title="Feature flags" subtitle="Control releases, audiences and variant allocation.">
          {!readOnly && (
            <button className="primary" onClick={create}>
              <Plus />
              New flag
            </button>
          )}
        </Heading>
        {config.flags.length ? (
          <section className="card">
            <div className="toolbar">
              <label className="input-icon">
                <Search />
                <input
                  type="search"
                  aria-label="Search flags"
                  placeholder="Search flags…"
                  value={query}
                  onChange={(e) => search(e.target.value)}
                />
              </label>
              <label className="input-icon">
                <ListFilter />
                <select aria-label="Filter status" value={filter} onChange={(e) => select(e.target.value)}>
                  <option>All flags</option>
                  <option>Enabled</option>
                  <option>Disabled</option>
                </select>
              </label>
            </div>
            <div className="flag-grid labels" aria-hidden="true">
              <span>Flag</span>
              <span>Type</span>
              <span>Targeting</span>
              <span>Default split</span>
              <span>Enabled</span>
              <span />
            </div>
            {flags.map((f) => (
              <div className="flag-grid flag-row" key={f.key}>
                <button disabled={readOnly} className="flag-name" onClick={() => edit(f)}>
                  <span className="tile">{f.experiment ? <FlaskConical /> : <FlagIcon />}</span>
                  <span className="grow">
                    <strong className="mono">{f.key}</strong>
                    {f.description && <small>{f.description}</small>}
                    {f.variables && <small>{f.variables.map((v) => v.key).join(" · ")}</small>}
                  </span>
                </button>
                <span className="badge">{kind(f)}</span>
                <span className="rule-count">
                  {f.rules.length} {f.rules.length === 1 ? "rule" : "rules"}
                </span>
                <Allocation flag={f} />
                {readOnly ? (
                  <small>{f.enabled ? "On" : "Off"}</small>
                ) : (
                  <Toggle
                    on={f.enabled}
                    label={`Enable ${f.key}`}
                    change={() =>
                      update({
                        ...config,
                        flags: config.flags.map((flag) =>
                          flag === f ? { ...f, enabled: !f.enabled } : flag,
                        ),
                      })
                    }
                  />
                )}
                {!readOnly && (
                  <button className="icon ghost" onClick={() => edit(f)} aria-label={`Edit ${f.key}`}>
                    <ChevronRight />
                  </button>
                )}
              </div>
            ))}
            {flags.length ? (
              <div className="pad">
                <small>
                  Showing {flags.length} of {config.flags.length}{" "}
                  {config.flags.length === 1 ? "flag" : "flags"}
                </small>
              </div>
            ) : (
              <div className="empty">
                <Search />
                <h2>No matching flags</h2>
                <button
                  onClick={() => {
                    search("")
                    select("All flags")
                  }}
                >
                  Reset filters
                </button>
              </div>
            )}
          </section>
        ) : (
          <div className="card empty">
            <span className="tile large">
              <FlagIcon />
            </span>
            {readOnly ? (
              <h2>No flags in this environment</h2>
            ) : (
              <>
                {" "}
                <h2>Create your first flag</h2>
                <p>
                  Choose a fallback, set targeting rules and preview your changes in the simulator before
                  publishing.
                </p>
                <button className="primary" onClick={create}>
                  Create flag
                  <ArrowRight />
                </button>
                {sample && (
                  <button className="ghost" onClick={sample}>
                    <Sparkles />
                    Load sample as draft
                  </button>
                )}
              </>
            )}
          </div>
        )}
      </>
    )
  },
)

export const Simulator = screen(
  "Simulator",
  (_: { config: Config; published: Config }) => ({
    input: pretty(sampleContext),
    time: "",
    decisions: undefined as Record<string, Decision> | undefined,
    error: "",
  }),
  (ui, { config, published }) => {
    const [input, setInput] = ui.bind("input")
    const [time, setTime] = ui.bind("time")
    const [decisions, setDecisions] = ui.bind("decisions")
    const [error, setError] = ui.bind("error")
    function run() {
      setError("")
      try {
        const context = validateContext(JSON.parse(input))
        setDecisions(evaluate(config, context, { now: time ? Date.parse(time) : Date.now(), explain: true }))
      } catch (err) {
        setDecisions(undefined)
        setError(errorText(err))
      }
    }
    return (
      <>
        <Heading
          title="Simulator"
          subtitle="Evaluate your draft locally without recording exposures or sending context."
        />
        <div className="columns">
          <div className="card stack pad">
            <div className="between">
              <h3 className="inline">
                <Braces />
                Context
              </h3>
              <button
                className="ghost"
                onClick={() => {
                  setInput(pretty(sampleContext))
                  setDecisions(undefined)
                  setError("")
                }}
              >
                Reset sample
              </button>
            </div>
            <textarea
              rows={19}
              spellCheck={false}
              value={input}
              aria-label="Context JSON"
              onChange={(e) => {
                setInput(e.target.value)
                setDecisions(undefined)
              }}
            />
            <label>
              Evaluation time (local, optional)
              <input
                type="datetime-local"
                value={time}
                onChange={(e) => {
                  setTime(e.target.value)
                  setDecisions(undefined)
                }}
              />
            </label>
            {error && <Alert>{error}</Alert>}
            <button disabled={!config.flags.length} className="primary" onClick={run}>
              <Play />
              Run simulation
            </button>
          </div>
          <div className="card">
            <div className="pad inline">
              <h3>Decisions</h3>
              <span className="badge">{config.flags.length}</span>
            </div>
            {!decisions ? (
              <div className="empty">
                <Play />
                <p>
                  {config.flags.length
                    ? "Run a simulation to inspect each decision and targeting trace."
                    : "Create a flag to try the simulator."}
                </p>
              </div>
            ) : (
              Object.entries(decisions).map(([name, decision]) => (
                <details key={name} open={Object.keys(decisions).length <= 4}>
                  <summary>
                    <ChevronRight />
                    <code>{name}</code>
                    <span className="badge Modified">{decision.variant}</span>
                  </summary>
                  <div className="pad stack">
                    <small>
                      {decision.reason}
                      {decision.rule && ` · ${decision.rule}`}
                      {decision.experiment && ` · ${decision.experiment}`}
                    </small>
                    {decision.variantName && <strong>{decision.variantName}</strong>}
                    {decision.variableKeys ? (
                      <>
                        <small>Assigned variables</small>
                        <pre>{pretty(decision.value)}</pre>
                      </>
                    ) : (
                      <>
                        {config.flags.find((f) => f.key === name)?.variables && (
                          <small>Named reads use code defaults. The raw fallback follows.</small>
                        )}
                        <pre>{pretty(decision.value)}</pre>
                      </>
                    )}
                    {decision.trace?.length ? (
                      <ol className="trace">
                        {decision.trace.map((line, i) => (
                          <li key={i}>{line}</li>
                        ))}
                      </ol>
                    ) : null}
                  </div>
                </details>
              ))
            )}
          </div>
        </div>
        <Impact draft={config} published={published} />
      </>
    )
  },
)
