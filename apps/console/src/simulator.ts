import { Command, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Clock, Effect, Result, Schema } from "effect"
import { evaluate, validateContext } from "@waystone/core/engine"
import { sampleContext } from "@waystone/core/sample"
import { Impact } from "./impact"
import { ConfigSchema } from "./api"
import { Braces, ChevronRight, Play } from "./icons"
import { Alert, Heading, errorText, pretty } from "./ui"

const SimulatorMessage = UiSchema.TaggedEnum({
  ClickedResetSample: {},
  UpdatedContext: { value: Schema.String },
  UpdatedTime: { value: Schema.String },
  ClickedRun: {},
  CompletedReadEvaluationTime: { now: Schema.Number },
})

const ReadEvaluationTime = Command.make("simulator/ReadEvaluationTime", {}, () =>
  Effect.map(Clock.currentTimeMillis, (now) => SimulatorMessage.CompletedReadEvaluationTime({ now })),
)

const Decision = Schema.Struct({
  variant: Schema.String,
  value: Schema.Json,
  variantName: Schema.optionalKey(Schema.String),
  variableKeys: Schema.optionalKey(Schema.Array(Schema.String)),
  reason: Schema.String,
  rule: Schema.optionalKey(Schema.String),
  experiment: Schema.optionalKey(Schema.String),
  unit: Schema.optionalKey(Schema.String),
  trace: Schema.optionalKey(Schema.Array(Schema.String)),
})

export const Simulator = Html.component({
  name: "Simulator",
  props: Schema.Struct({ config: ConfigSchema, published: ConfigSchema }),
  model: Schema.Struct({
    input: Schema.String,
    time: Schema.String,
    decisions: Schema.NullOr(Schema.Record(Schema.String, Decision)),
    error: Schema.String,
  }),
  message: SimulatorMessage,
}).make({
  init: () => ({ input: pretty(sampleContext), time: "", decisions: null, error: "" }),
  update: {
    ClickedResetSample: ($) => $.evolve({ input: pretty(sampleContext), decisions: null, error: "" }),
    UpdatedContext: ($, { value }) => $.evolve({ input: value, decisions: null, error: "" }),
    UpdatedTime: ($, { value }) => $.evolve({ time: value, decisions: null, error: "" }),
    ClickedRun: ($) => $.run(ReadEvaluationTime.make()),
    CompletedReadEvaluationTime: ($, { now }) => {
      const { time, input } = $.model
      return Result.match(
        Result.try(() =>
          evaluate($.props.config, validateContext(JSON.parse(input)), {
            now: time ? Date.parse(time) : now,
            explain: true,
          }),
        ),
        {
          onSuccess: (decisions) => $.evolve({ decisions, error: "" }),
          onFailure: (err) => $.evolve({ decisions: null, error: errorText(err) }),
        },
      )
    },
  },
  view: (h, { input, time, decisions, error }) => {
    const { config, published } = h.props
    return h.div.class("view-fragment").children(
      Heading(h, {
        title: "Simulator",
        subtitle: "Evaluate your draft locally without recording exposures or sending context.",
      }),
      h.div.class("columns").children(
        h.div.class("card stack pad").children(
          h.div
            .class("between")
            .children(
              h.h3.class("inline").children(Braces(h), "Context"),
              h.button
                .class("ghost")
                .on("click", SimulatorMessage.ClickedResetSample())
                .children("Reset sample"),
            ),
          h.textarea
            .attr("rows", "19")
            .attr("spellcheck", "false")
            .value(input)
            .attr("aria-label", "Context JSON")
            .on("input", ({ value }) => SimulatorMessage.UpdatedContext({ value })),
          h.label(
            "Evaluation time (local, optional)",
            h.input
              .attr("type", "datetime-local")
              .value(time)
              .on("input", ({ value }) => SimulatorMessage.UpdatedTime({ value })),
          ),
          error && Alert(h, { children: error }),
          h.button
            .disabled(!config.flags.length)
            .class("primary")
            .on("click", SimulatorMessage.ClickedRun())
            .children(Play(h), "Run simulation"),
        ),
        h.div.class("card").children(
          h.div
            .class("pad inline")
            .children(h.h3("Decisions"), h.span.class("badge").children(String(config.flags.length))),
          !decisions
            ? h.div
                .class("empty")
                .children(
                  Play(h),
                  h.p(
                    config.flags.length
                      ? "Run a simulation to inspect each decision and targeting trace."
                      : "Create a flag to try the simulator.",
                  ),
                )
            : Object.entries(decisions).map(([name, decision]) =>
                h.details
                  .attr("open", Object.keys(decisions).length <= 4 ? "" : undefined)
                  .key(name)
                  .children(
                    h.summary(
                      ChevronRight(h),
                      h.code(name),
                      h.span.class("badge Modified").children(decision.variant),
                    ),
                    h.div
                      .class("pad stack")
                      .children(
                        h.small(
                          decision.reason,
                          decision.rule && ` · ${decision.rule}`,
                          decision.experiment && ` · ${decision.experiment}`,
                        ),
                        decision.variantName && h.strong(decision.variantName),
                        decision.variableKeys
                          ? [h.small("Assigned variables"), h.pre(pretty(decision.value))]
                          : [
                              config.flags.find((f) => f.key === name)?.variables &&
                                h.small("Named reads use code defaults. The raw fallback follows."),
                              h.pre(pretty(decision.value)),
                            ],
                        decision.trace?.length
                          ? h.ol
                              .class("trace")
                              .children(decision.trace.map((line, i) => h.li.key(String(i)).children(line)))
                          : null,
                      ),
                  ),
              ),
        ),
      ),
      Impact(h, { props: { draft: config, published } }),
    )
  },
})
