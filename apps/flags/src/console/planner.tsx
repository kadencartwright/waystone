import { screen } from "./screen"
import { Calculator, ChevronRight } from "./icons"
import { gatesFor } from "../core/measurement.js"
import { plan } from "../core/stats.js"
import type { Flag, Metric } from "../core/types.js"
import { Alert, count, errorText } from "./ui"

function units(m: Metric) {
  return m.aggregation === "sum" || m.aggregation === "average"
    ? { scale: 1, label: m.currency ?? "mean", min: m.min ?? 0, max: m.max }
    : { scale: 100, label: "%", min: 0, max: 100 }
}

export const Planner = screen(
  "Planner",
  (_: { flag: Flag }) => ({ answer: undefined as ReturnType<typeof plan> | undefined, error: "" }),
  (ui, { flag }) => {
    const exp = flag.experiment!
    const metrics = gatesFor(exp)
    const [answer, setAnswer] = ui.bind("answer")
    const [error, setError] = ui.bind("error")
    return (
      <details>
        <summary>
          <ChevronRight />
          Plan sample size
        </summary>
        <form
          className="pad stack"
          onChange={() => {
            setAnswer(undefined)
            setError("")
          }}
          onSubmit={(e) => {
            e.preventDefault()
            const data = new FormData(e.currentTarget)
            const rates = Object.fromEntries(
              metrics.map((m, i) => [
                m.key,
                {
                  control: Number(data.get("c" + i)) / units(m).scale,
                  treatment: Number(data.get("t" + i)) / units(m).scale,
                },
              ]),
            )
            try {
              setAnswer(plan(exp, flag.variants, rates))
            } catch (err) {
              setError(errorText(err))
            }
          }}
        >
          <p>
            Enter expected conversion percentages or bounded per-unit means. The planner assumes all
            challengers have the same outcomes and targets at least 80% power for the metric gates.
          </p>
          {metrics.map((m, i) => {
            const { min, max, label } = units(m)
            return (
              <div className="triple" key={m.key}>
                <strong>{m.key}</strong>
                <label>
                  Control ({label})
                  <input name={"c" + i} type="number" required min={min} max={max} step="any" />
                </label>
                <label>
                  Challenger ({label})
                  <input name={"t" + i} type="number" required min={min} max={max} step="any" />
                </label>
              </div>
            )
          })}
          <button className="start">
            <Calculator />
            Estimate traffic
          </button>
          {error && <Alert>{error}</Alert>}
          {answer === null && (
            <Alert>
              The assumed values must clear the primary goal and every guardrail with enough margin for a
              finite estimate.
            </Alert>
          )}
          {answer && (
            <div className="stack">
              <h3>{count(answer.perArm)} mature units per arm</h3>
              <p>
                Allow roughly {count(answer.total)} {exp.measurement?.activation ? "activated" : "eligible"}{" "}
                units at this split, plus time for the {exp.windowHours}-hour window. This conservative bound
                can substantially overestimate the traffic needed.
              </p>
            </div>
          )}
        </form>
      </details>
    )
  },
)
