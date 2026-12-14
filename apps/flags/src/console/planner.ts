import { type DomEvent } from "./view"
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
    return (h) => {
      return h.details(
        h.summary(ChevronRight(h), "Plan sample size"),
        h.form
          .class("pad stack")
          .prop("oninput", () => {
            setAnswer(undefined)
            setError("")
          })
          .prop("onsubmit", (e: DomEvent<HTMLFormElement, globalThis.SubmitEvent>) => {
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
          })
          .children(
            h.p(
              "Enter expected conversion percentages or bounded per-unit means. The planner assumes all challengers have the same outcomes and targets at least 80% power for the metric gates.",
            ),
            metrics.map((m, i) => {
              const { min, max, label } = units(m)
              return h.div
                .class("triple")
                .key(m.key)
                .children(
                  h.strong(m.key),
                  h.label(
                    "Control (",
                    label,
                    ")",
                    h.input
                      .attr("name", "c" + i)
                      .attr("type", "number")
                      .attr("required", "")
                      .attr("min", String(min))
                      .attr("max", String(max))
                      .attr("step", "any"),
                  ),
                  h.label(
                    "Challenger (",
                    label,
                    ")",
                    h.input
                      .attr("name", "t" + i)
                      .attr("type", "number")
                      .attr("required", "")
                      .attr("min", String(min))
                      .attr("max", String(max))
                      .attr("step", "any"),
                  ),
                )
            }),
            h.button.class("start").children(Calculator(h), "Estimate traffic"),
            error && Alert(h, { children: error }),
            answer === null &&
              Alert(h, {
                children:
                  "The assumed values must clear the primary goal and every guardrail with enough margin for a finite estimate.",
              }),
            answer &&
              h.div
                .class("stack")
                .children(
                  h.h3(count(answer.perArm), " mature units per arm"),
                  h.p(
                    "Allow roughly ",
                    count(answer.total),
                    " ",
                    exp.measurement?.activation ? "activated" : "eligible",
                    " ",
                    "units at this split, plus time for the ",
                    String(exp.windowHours),
                    "-hour window. This conservative bound can substantially overestimate the traffic needed.",
                  ),
                ),
          ),
      )
    }
  },
)
