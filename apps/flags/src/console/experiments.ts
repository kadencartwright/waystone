import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { group, type UI } from "./view"
import { ConfigSchema, ConsoleApi, FlagSchema, RequestError, Session } from "./api"
import { failureMessage } from "./effects"
import { ExperimentSchema } from "./variant-form"
import { Planner } from "./planner"
import { ChartNoAxesColumn, FlaskConical, Pencil, Plus, RefreshCw, Search } from "./icons"
import type { Metric } from "../core/types.js"
import { metricsFor } from "../core/measurement.js"
import type { Report } from "../core/stats.js"
import { Alert, Heading, Modal, ResourceState, count, percent } from "./ui"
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

export function MetricReport<M>(
  h: UI<M>,
  { metric, index, report }: { metric: Metric; index: number; report: Report },
) {
  const numeric = metric.aggregation === "sum" || metric.aggregation === "average" ? metric : undefined
  const secondary = report.arms[0]?.metrics[index]?.secondary
  const bayesian = report.inference === "bayesian"
  const amount = (value: number, signed = false) =>
    value.toLocaleString(undefined, {
      ...(numeric?.currency && { style: "currency", currency: numeric.currency, currencyDisplay: "code" }),
      maximumSignificantDigits: 6,
      signDisplay: signed ? "exceptZero" : "auto",
    })
  const value = numeric ? amount : percent
  const delta = numeric ? (v: number) => amount(v, true) : pp
  return h.section.class("stack").children(
    h.div(
      h.h3(metric.key),
      h.small(
        secondary ? "Secondary" : index === 0 ? "Primary" : "Guardrail",
        " · ",
        metric.direction,
        " ·",
        " ",
        secondary
          ? "Informational only"
          : `${index === 0 ? "minimum gain" : "maximum harm"} ${value(metric.threshold)} absolute`,
        metric.definition && ` · ${metric.definition.key} v${metric.definition.revision}`,
      ),
      numeric &&
        h.small(
          "Each unit contributes its ",
          numeric.aggregation,
          " between ",
          amount(numeric.min ?? 0),
          " and",
          " ",
          amount(numeric.max),
          ". Units without events contribute zero.",
        ),
    ),
    h.div.class("table-wrap").children(
      h.table(
        h.thead(
          h.tr(
            h.th("Variant"),
            h.th(numeric ? "Events" : "Conversions"),
            numeric?.aggregation === "sum" && h.th("Bounded total"),
            h.th(
              bayesian ? "Posterior mean and interval" : numeric ? "Mean and interval" : "Rate and interval",
            ),
            h.th("Difference vs control", numeric ? "" : " (pp)"),
            bayesian && h.th("Chance of improvement"),
          ),
        ),
        h.tbody(
          report.arms.map((arm) => {
            const cell = arm.metrics[index]
            const point = cell.posteriorMean ?? ("mean" in cell ? cell.mean : cell.rate)
            return h.tr
              .key(arm.variant)
              .children(
                h.td(arm.variant),
                h.td(
                  "events" in cell
                    ? [
                        count(cell.events),
                        h.small(count(cell.clipped), " of ", count(arm.n), " units clipped"),
                      ]
                    : [
                        count(cell.conversions),
                        " / ",
                        count(arm.n),
                        bayesian && cell.rate !== null && h.small(percent(cell.rate), " observed"),
                      ],
                ),
                "aggregation" in cell && cell.aggregation === "sum" && h.td(amount(cell.sum)),
                h.td(
                  point === null
                    ? "—"
                    : [value(point), h.small(value(cell.lower), " to ", value(cell.upper))],
                ),
                h.td(
                  arm.variant === report.control || cell.delta === null
                    ? "—"
                    : [delta(cell.delta), h.small(delta(cell.deltaLower), " to ", delta(cell.deltaUpper))],
                ),
                bayesian &&
                  h.td(
                    cell.probabilityBetter === undefined
                      ? "—"
                      : cell.probabilityBetter < 0.001
                        ? "< 0.1%"
                        : cell.probabilityBetter > 0.999
                          ? "> 99.9%"
                          : percent(cell.probabilityBetter),
                  ),
              )
          }),
        ),
      ),
    ),
  )
}

const interval = {
  metric: Schema.String,
  secondary: Schema.optionalKey(Schema.Boolean),
  posteriorMean: Schema.optionalKey(Schema.Number),
  probabilityBetter: Schema.optionalKey(Schema.Number),
  lower: Schema.Number,
  upper: Schema.Number,
  delta: Schema.NullOr(Schema.Number),
  deltaLower: Schema.Number,
  deltaUpper: Schema.Number,
}
const Estimate = Schema.Union([
  Schema.Struct({ ...interval, conversions: Schema.Number, rate: Schema.NullOr(Schema.Number) }),
  Schema.Struct({
    ...interval,
    aggregation: Schema.Literals(["sum", "average"]),
    events: Schema.Number,
    clipped: Schema.Number,
    sum: Schema.Number,
    mean: Schema.NullOr(Schema.Number),
  }),
])
export const Recommendation = Schema.Struct({
  experiment: ExperimentSchema,
  pending: Schema.Number,
  report: Schema.Struct({
    inference: Schema.Literals(["sequential", "bayesian"]),
    control: Schema.String,
    total: Schema.Number,
    alpha: Schema.Number,
    srm: Schema.Struct({ pValue: Schema.Number, mismatch: Schema.Boolean }),
    arms: Schema.mutable(
      Schema.Array(
        Schema.Struct({
          variant: Schema.String,
          n: Schema.Number,
          expected: Schema.Number,
          decision: Schema.Literals(["control", "collect", "ship", "reject", "invalid"]),
          reasons: Schema.mutable(Schema.Array(Schema.String)),
          metrics: Schema.mutable(Schema.Array(Estimate)),
        }),
      ),
    ),
    activations: Schema.optionalKey(
      Schema.mutable(
        Schema.Array(
          Schema.Struct({
            variant: Schema.String,
            exposed: Schema.Number,
            activated: Schema.Number,
            waiting: Schema.Number,
            expired: Schema.Number,
          }),
        ),
      ),
    ),
  }),
  rollout: Schema.Struct({
    version: Schema.Number,
    flag: Schema.optionalKey(Schema.String),
    variants: Schema.Array(Schema.String),
    reason: Schema.String,
  }),
})

const reportArgs = { session: Session, id: Schema.String }
const reportPath = (id: string) => "recommend/" + encodeURIComponent(id)
class GetRecommendation extends Query.Service<GetRecommendation>()("experiments/GetRecommendation", {
  args: reportArgs,
  success: Recommendation,
  error: RequestError,
  staleTime: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { request } = yield* ConsoleApi
      return ({ session, id }) => request<typeof Recommendation.Type>(session, reportPath(id))
    }),
  )
}
const RefreshRecommendation = Command.make(
  "experiments/RefreshRecommendation",
  { args: reportArgs },
  (args) => GetRecommendation.invalidate(args).pipe(Effect.as(Component.noop)),
)
const ResultsMessage = UiSchema.TaggedEnum({
  RequestedCloseDialog: {},
  ClickedPropose: { variant: Schema.String },
  ClickedRefresh: {},
  SucceededProposeRollout: { variant: Schema.String },
  FailedProposeRollout: { reason: Schema.String },
})
const ResultsEvents = UiSchema.TaggedEnum({ RequestedClose: {} })
const ResultsModel = UiSchema.TaggedEnum({
  Ready: {},
  Submitting: {},
  Submitted: { variant: Schema.String },
  Failed: { reason: Schema.String },
})

class ProposeRollout extends Command.Service<ProposeRollout>()("experiments/ProposeRollout", {
  args: { ...reportArgs, variant: Schema.String, version: Schema.Number },
  success: ResultsMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { request } = yield* ConsoleApi
      return ({ session, id, variant, version }) =>
        request(session, reportPath(id), { version, variant }, "POST").pipe(
          Effect.matchCause({
            onSuccess: () => ResultsMessage.SucceededProposeRollout({ variant }),
            onFailure: (cause) => ResultsMessage.FailedProposeRollout({ reason: failureMessage(cause) }),
          }),
        )
    }),
  )
}

const Results = Html.component({
  name: "Results",
  props: Schema.Struct({ ...reportArgs, readOnly: Schema.Boolean }),
  model: ResultsModel,
  message: ResultsMessage,
  events: ResultsEvents,
  queries: {
    recommendation: { query: GetRecommendation, args: ({ props: { id, session } }) => ({ id, session }) },
  },
})
  .make({
    init: () => ResultsModel.Ready(),
    update: {
      RequestedCloseDialog: ($) =>
        $.model._tag === "Submitting" ? $.model : $.emit(ResultsEvents.RequestedClose()),
      ClickedRefresh: ($) => {
        const { id, session } = $.props
        return $.set($.model._tag === "Failed" ? ResultsModel.Ready() : $.model).run(
          RefreshRecommendation.make({ id, session }),
        )
      },
      ClickedPropose: ($, { variant }) => {
        const { recommendation } = $.queries
        const { id, session, readOnly } = $.props
        if (
          readOnly ||
          $.model._tag === "Submitting" ||
          $.model._tag === "Submitted" ||
          !AsyncResult.isSuccess(recommendation) ||
          !recommendation.value.rollout.variants.includes(variant)
        )
          return $.model
        return $.set(ResultsModel.Submitting()).run(
          ProposeRollout.make({ id, session, variant, version: recommendation.value.rollout.version }),
        )
      },
      SucceededProposeRollout: (_, { variant }) => ResultsModel.Submitted({ variant }),
      FailedProposeRollout: (_, { reason }) => ResultsModel.Failed({ reason }),
    },
    view: (h, model) => {
      const { readOnly, id } = h.props
      const { recommendation } = h.queries
      const data = AsyncResult.isSuccess(recommendation) ? recommendation.value : undefined
      const busy = model._tag === "Submitting"
      const error = model._tag === "Failed" && model.reason
      const queued = model._tag === "Submitted" && model.variant
      const retry = ResultsMessage.ClickedRefresh()
      const close = ResultsMessage.RequestedCloseDialog()
      return Modal(h, {
        title: id,
        label: "Experiment results",
        close,
        wide: true,
        children: group(
          h.div.class("modal-body stack").children(
            !data
              ? ResourceState(h, {
                  retry,
                  error: AsyncResult.isFailure(recommendation)
                    ? failureMessage(recommendation.cause)
                    : undefined,
                })
              : group(
                  h.div
                    .class("triple card pad")
                    .children(
                      h.div(h.small("Completed windows"), h.h2(count(data.report.total))),
                      h.div(h.small("Pending"), h.h2(count(data.pending))),
                      h.div(
                        h.small("Allocation test"),
                        h.h2(
                          data.report.total
                            ? `p ${data.report.srm.pValue < 0.001 ? "< 0.001" : "= " + data.report.srm.pValue.toFixed(3)}`
                            : "—",
                        ),
                      ),
                    ),
                  data.report.srm.mismatch &&
                    Alert(h, {
                      children:
                        "Sample ratio mismatch. Check assignment and exposure tracking before acting on any result.",
                    }),
                  h.p(
                    "Only units with a complete ",
                    String(data.experiment.windowHours),
                    "-hour window",
                    data.experiment.measurement?.latenessMinutes
                      ? ` plus ${data.experiment.measurement.latenessMinutes} minutes for late events`
                      : "",
                    " ",
                    "count. Each arm requires at least ",
                    count(data.experiment.minPerArm),
                    " units.",
                    " ",
                    data.report.inference === "bayesian"
                      ? "Bayesian credible intervals use a uniform prior. Chance of improvement compares each variant to control. Recommendations also require clearing the practical thresholds."
                      : "Sequential intervals cover the primary metric and guardrails across all arms and repeated looks.",
                    " ",
                    "The decision intervals use a ",
                    percent(1 - data.report.alpha),
                    " level. Secondary metrics are descriptive.",
                  ),
                  data.report.activations &&
                    h.section.class("card pad stack").children(
                      h.h3("Activation · ", data.experiment.measurement?.activation),
                      h.p(
                        "Windows start at activation. Check that the trigger is independent of treatment before drawing conclusions.",
                      ),
                      data.report.activations.map((a) =>
                        h.small
                          .key(a.variant)
                          .children(
                            a.variant,
                            " · ",
                            count(a.activated),
                            " activated out of ",
                            count(a.exposed),
                            " exposed ·",
                            " ",
                            count(a.waiting),
                            " waiting · ",
                            count(a.expired),
                            " expired",
                          ),
                      ),
                    ),
                  h.div.class("wrap").children(
                    data.report.arms.map((a) =>
                      h.div
                        .class("card pad grow")
                        .key(a.variant)
                        .children(
                          h.div
                            .class("between")
                            .children(
                              h.strong(a.variant),
                              h.span.class(`badge ${a.decision}`).children(decisions[a.decision]),
                            ),
                          h.small(count(a.n), " observed · ", count(Math.round(a.expected)), " expected"),
                          a.reasons.map((reason) => h.small.key(reason).children(reason)),
                        ),
                    ),
                  ),
                  h.section.class("card pad stack").children(
                    h.h3("Rollout review"),
                    h.p(data.rollout.reason),
                    queued
                      ? Alert(h, {
                          success: true,
                          children: [
                            "Submitted ",
                            queued,
                            " for independent review in Governance. The live release is unchanged.",
                          ],
                        })
                      : data.rollout.variants.length > 0 &&
                          group(
                            h.small(
                              "Approval ends this experiment and serves the selected variant to everyone matching",
                              " ",
                              data.rollout.flag,
                              " in v",
                              String(data.rollout.version),
                              ". Unpublished edits stay separate.",
                            ),
                            readOnly
                              ? h.small("An editor or admin can request review.")
                              : h.div.class("inline").children(
                                  data.rollout.variants.map((variant) =>
                                    h.button
                                      .class("primary")
                                      .disabled(busy)
                                      .on("click", ResultsMessage.ClickedPropose({ variant }))
                                      .key(variant)
                                      .children(
                                        variant === data.report.control
                                          ? "Propose rollback to "
                                          : "Propose shipping ",
                                        variant,
                                      ),
                                  ),
                                ),
                          ),
                    error && Alert(h, { children: error }),
                  ),
                  metricsFor(data.experiment).map((metric, i) =>
                    MetricReport(h, { metric, index: i, report: data.report }).key(metric.key),
                  ),
                ),
          ),
          h.footer(
            h.button.disabled(busy).on("click", retry).children(RefreshCw(h), "Refresh"),
            h.button.class("primary").disabled(busy).on("click", close).children("Done"),
          ),
        ),
      })
    },
  })
  .pipe(Component.provide([GetRecommendation.layer, ProposeRollout.layer]))

const ExperimentsMessage = UiSchema.TaggedEnum({
  ClickedCreate: {},
  ClickedEdit: { flag: FlagSchema },
  ClickedViewResults: { id: Schema.String },
  SubmittedLookup: { id: Schema.String },
  RequestedCloseResults: {},
})
const ExperimentsEvents = UiSchema.TaggedEnum({
  RequestedCreate: {},
  RequestedEdit: { flag: FlagSchema },
})

export const Experiments = Html.component({
  name: "Experiments",
  props: Schema.Struct({
    session: Session,
    config: ConfigSchema,
    published: ConfigSchema,
    readOnly: Schema.Boolean,
  }),
  model: Schema.Struct({ report: Schema.NullOr(Schema.String) }),
  message: ExperimentsMessage,
  events: ExperimentsEvents,
}).make({
  init: () => ({ report: null }),
  update: {
    ClickedCreate: ($) => $.emit(ExperimentsEvents.RequestedCreate()),
    ClickedEdit: ($, { flag }) => $.emit(ExperimentsEvents.RequestedEdit({ flag })),
    ClickedViewResults: ($, { id }) => $.evolve({ report: id }),
    SubmittedLookup: ($, { id }) => $.evolve({ report: id }),
    RequestedCloseResults: ($) => $.evolve({ report: null }),
  },
  view: (h, { report }) => {
    const { session, config, published, readOnly } = h.props
    const runs = config.flags.filter((flag) => flag.experiment)
    return h.div.class("view-fragment").children(
      Heading(h, {
        title: "Experiments",
        subtitle: "Compare conversions, revenue and guardrails across variants.",
        children:
          !readOnly &&
          h.button
            .class("primary")
            .on("click", ExperimentsMessage.ClickedCreate())
            .children(Plus(h), "New experiment"),
      }),
      h.div.class("stack").children(
        runs.length
          ? runs.map((f) => {
              const exp = f.experiment!
              const live = published.flags.find((v) => v.experiment?.id === exp.id)
              const changed = live && JSON.stringify(live) !== JSON.stringify(f)
              return h.div
                .class("card pad stack")
                .key(f.key)
                .children(
                  h.div
                    .class("between")
                    .children(
                      h.div
                        .class("inline")
                        .children(
                          h.span.class("tile").children(FlaskConical(h)),
                          h.div(
                            h.h3(exp.id),
                            h.small(f.key, " · ", exp.inference === "bayesian" ? "Bayesian" : "Sequential"),
                          ),
                        ),
                      h.span
                        .class(`badge ${live?.enabled ? "Added" : ""}`)
                        .children(!live ? "Draft" : live.enabled ? "Running" : "Paused"),
                    ),
                  changed &&
                    h.small(
                      "Settings below include draft changes. Status and results reflect the published design.",
                    ),
                  h.div
                    .class("triple")
                    .children(
                      h.div(h.small("Primary event"), h.strong(exp.primary.key)),
                      h.div(h.small("Conversion window"), h.strong(String(exp.windowHours), " hours")),
                      h.div(h.small("Variant split"), Allocation(h, { flag: f })),
                    ),
                  h.div
                    .class("inline")
                    .children(
                      !readOnly &&
                        h.button
                          .on("click", ExperimentsMessage.ClickedEdit({ flag: f }))
                          .children(Pencil(h), "Edit"),
                      live &&
                        h.button
                          .on("click", ExperimentsMessage.ClickedViewResults({ id: exp.id }))
                          .children(ChartNoAxesColumn(h), "View results"),
                    ),
                  Planner(h, {
                    key: JSON.stringify([f.experiment, f.variants.map((v) => v.weight)]),
                    props: { flag: f },
                  }),
                )
            })
          : h.div
              .class("card empty")
              .children(
                h.span.class("tile large").children(FlaskConical(h)),
                h.h2("No experiments yet"),
                !readOnly &&
                  h.p(
                    "Start with a hypothesis, choose a primary event and set limits for any guardrail metrics.",
                  ),
              ),
        h.form
          .class("card pad stack")
          .on("submit", ({ fields }) => ExperimentsMessage.SubmittedLookup({ id: fields.id }))
          .children(
            h.h3("Look up a previous experiment"),
            h.div
              .class("inline")
              .children(
                h.input
                  .attr("name", "id")
                  .attr("required", "")
                  .attr("pattern", "[A-Za-z0-9][A-Za-z0-9._\\-]{0,95}")
                  .attr("aria-label", "Published experiment ID")
                  .attr("placeholder", "Published experiment ID"),
                h.button(Search(h), "View results"),
              ),
          ),
      ),
      report &&
        Results(h, {
          key: report,
          props: { id: report, session, readOnly },
          onEmit: { RequestedClose: () => ExperimentsMessage.RequestedCloseResults() },
        }),
    )
  },
})
