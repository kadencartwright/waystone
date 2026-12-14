import { group, type UI, type DomEvent, handle } from "./view"
import { Effect } from "effect"
import { screen } from "./screen"
import { Planner } from "./planner"
import { ChartNoAxesColumn, FlaskConical, Pencil, Plus, RefreshCw, Search } from "./icons"
import type { Config, Experiment, Flag, Metric } from "../core/types.js"
import { metricsFor } from "../core/measurement.js"
import type { Report } from "../core/stats.js"
import { request, getResource, type Session } from "./api"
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

export function MetricReport(
  h: UI,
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

type Rollout = { version: number; flag?: string; variants: string[]; reason: string }

const Results = screen(
  "Results",
  (_: { session: Session; id: string; close: () => void; readOnly?: boolean }) => {
    const resourceAttempt = 0
    const resourceResult: {
      data?: { experiment: Experiment; pending: number; report: Report; rollout: Rollout }
      error?: string
    } = {}
    const queued = ""
    return { resourceAttempt, resourceResult, queued }
  },
  (ui, { session, id, close, readOnly }) => {
    const path = `recommend/${encodeURIComponent(id)}`
    const resource = getResource<{
      experiment: Experiment
      pending: number
      report: Report
      rollout: Rollout
    }>(ui, session, path)
    const data = resource.data
    const { busy, error, run, clearError } = ui.action()
    const [queued, setQueued] = ui.bind("queued")
    function propose(variant: string) {
      if (!data || busy || queued) return
      run(
        Effect.gen(function* () {
          yield* request(session, path, { version: data.rollout.version, variant }, "POST")
          setQueued(variant)
        }),
      )
    }
    return (h) => {
      return Modal(h, {
        title: id,
        label: "Experiment results",
        close: () => {
          if (!busy) close()
        },
        wide: true,
        children: group(
          h.div.class("modal-body stack").children(
            !data
              ? ResourceState(h, { ...resource })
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
                                      .on(
                                        "click",
                                        handle(() => propose(variant)),
                                      )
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
            h.button
              .disabled(busy)
              .on(
                "click",
                handle(() => {
                  clearError()
                  resource.retry()
                }),
              )
              .children(RefreshCw(h), "Refresh"),
            h.button.class("primary").disabled(busy).on("click", handle(close)).children("Done"),
          ),
        ),
      })
    }
  },
)

export const Experiments = screen(
  "Experiments",
  (_: {
    session: Session
    config: Config
    published: Config
    edit: (flag: Flag) => void
    create: () => void
    readOnly?: boolean
  }) => ({ report: "" }),
  (ui, { session, config, published, edit, create, readOnly }) => {
    const [report, setReport] = ui.bind("report")
    const runs = config.flags.filter((flag) => flag.experiment)
    return (h) => {
      return group(
        Heading(h, {
          title: "Experiments",
          subtitle: "Compare conversions, revenue and guardrails across variants.",
          children:
            !readOnly &&
            h.button.class("primary").on("click", handle(create)).children(Plus(h), "New experiment"),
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
                    h.div.class("inline").children(
                      !readOnly &&
                        h.button
                          .on(
                            "click",
                            handle(() => edit(f)),
                          )
                          .children(Pencil(h), "Edit"),
                      live &&
                        h.button
                          .on(
                            "click",
                            handle(() => setReport(exp.id)),
                          )
                          .children(ChartNoAxesColumn(h), "View results"),
                    ),
                    Planner(h, { flag: f }, JSON.stringify([f.experiment, f.variants.map((v) => v.weight)])),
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
            .prop("onsubmit", (e: DomEvent<HTMLFormElement, globalThis.SubmitEvent>) => {
              e.preventDefault()
              setReport(String(new FormData(e.currentTarget).get("id")))
            })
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
        report && Results(h, { id: report, session, close: () => setReport(""), readOnly }),
      )
    }
  },
)
