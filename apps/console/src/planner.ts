import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Result, Schema } from "effect"
import { FlagSchema } from "./api"
import { Calculator, ChevronRight } from "./icons"
import { gatesFor } from "@waystone/core/measurement"
import { plan } from "@waystone/core/stats"
import type { Metric } from "@waystone/core/types"
import { Alert, count, errorText } from "./ui"

function units(m: Metric) {
  return m.aggregation === "sum" || m.aggregation === "average"
    ? { scale: 1, label: m.currency ?? "mean", min: m.min ?? 0, max: m.max }
    : { scale: 100, label: "%", min: 0, max: 100 }
}

const PlannerMessage = UiSchema.TaggedEnum({
  UpdatedAssumption: {},
  SubmittedAssumptions: { fields: Schema.Record(Schema.String, Schema.String) },
})
const PlannerModel = UiSchema.TaggedEnum({
  Editing: {},
  Estimated: { perArm: Schema.Number, total: Schema.Number },
  Inconclusive: {},
  Invalid: { reason: Schema.String },
})

export const Planner = Html.component({
  name: "Planner",
  props: Schema.Struct({ flag: FlagSchema }),
  model: PlannerModel,
  message: PlannerMessage,
}).make({
  init: () => PlannerModel.Editing(),
  update: {
    UpdatedAssumption: () => PlannerModel.Editing(),
    SubmittedAssumptions: ($, { fields }) => {
      const { flag } = $.props
      const exp = flag.experiment!
      const rates = Object.fromEntries(
        gatesFor(exp).map((m, i) => [
          m.key,
          {
            control: Number(fields["c" + i]) / units(m).scale,
            treatment: Number(fields["t" + i]) / units(m).scale,
          },
        ]),
      )
      return Result.match(
        Result.try(() => plan(exp, flag.variants, rates)),
        {
          onSuccess: (answer) =>
            answer
              ? PlannerModel.Estimated({ perArm: answer.perArm, total: answer.total })
              : PlannerModel.Inconclusive(),
          onFailure: (err) => PlannerModel.Invalid({ reason: errorText(err) }),
        },
      )
    },
  },
  view: (h, model) => {
    const exp = h.props.flag.experiment!
    const metrics = gatesFor(exp)
    return h.details(
      h.summary(ChevronRight(h), "Plan sample size"),
      h.form
        .class("pad stack")
        .on("submit", ({ fields }) => PlannerMessage.SubmittedAssumptions({ fields }))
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
                    .attr("step", "any")
                    .on("input", PlannerMessage.UpdatedAssumption()),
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
                    .attr("step", "any")
                    .on("input", PlannerMessage.UpdatedAssumption()),
                ),
              )
          }),
          h.button.class("start").children(Calculator(h), "Estimate traffic"),
          model._tag === "Invalid" && Alert(h, { children: model.reason }),
          model._tag === "Inconclusive" &&
            Alert(h, {
              children:
                "The assumed values must clear the primary goal and every guardrail with enough margin for a finite estimate.",
            }),
          model._tag === "Estimated" &&
            h.div
              .class("stack")
              .children(
                h.h3(count(model.perArm), " mature units per arm"),
                h.p(
                  "Allow roughly ",
                  count(model.total),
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
  },
})
