import { css, type UI, handle } from "./view"
import type { ValueFormat } from "../core/insights"
import type { Row } from "../core/studio"
import { formatted } from "./chart-format"
import { funnelSeries } from "./funnel-model"
import "./funnel-chart.css"

type FunnelProps = {
  rows: Row[]
  columns: string[]
  format?: ValueFormat
  onDrill?: (label: string, series?: string) => void
}

const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 })
const rate = (ratio?: number) => (ratio === undefined ? "—" : percent.format(ratio))

export function FunnelChart(h: UI, { rows, columns, format, onDrill }: FunnelProps) {
  const groups = funnelSeries(rows, columns)
  const amount = (n?: number) => (n === undefined ? "—" : formatted(n, format))
  const loss = (n: number) => (format === "percent" ? formatted(n) + " pp" : amount(n))
  return h.div.class("funnel-chart").children(
    groups.length > 1 &&
      groups[0].steps.length > 1 &&
      groups.every((g) => g.ordered) &&
      h.details
        .class("funnel-compare")
        .attr("open", "")
        .children(
          h.summary("Compare ", String(groups.length), " groups"),
          h.small("Each column shows the share of that group’s starting value."),
          h.div.class("studio-heat table-wrap").children(
            h.table(
              h.thead(
                h.tr(
                  h.th.attr("scope", "col").children("Group · Start"),
                  groups[0].steps
                    .slice(1)
                    .map((step) => h.th.attr("scope", "col").key(step.label).children(step.label)),
                ),
              ),
              h.tbody(
                groups.map(({ series, start, steps }) =>
                  h.tr.key(String(series ?? "")).children(
                    h.th.attr("scope", "row").children(series, " · ", amount(start)),
                    steps.slice(1).map((step) =>
                      h.td
                        .prop(
                          "style",
                          css({ backgroundColor: `rgba(18,131,120,${(step.overall ?? 0) * 0.36})` }),
                        )
                        .key(step.label)
                        .children(
                          rate(step.overall),
                          onDrill &&
                            step.value !== undefined &&
                            h.button
                              .attr("type", "button")
                              .attr(
                                "aria-label",
                                [series, step.label, rate(step.overall), "Inspect people"].join(" · "),
                              )
                              .on(
                                "click",
                                handle(() => onDrill(step.label, series)),
                              ),
                        ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
    h.div.class("funnel-groups").children(
      groups.map(({ series, steps, start, end, largest, drops, ordered }) => {
        const converted = steps.length > 1 ? steps.at(-1)?.overall : undefined
        return h.section
          .class("funnel-group")
          .attr("aria-label", series ?? "Funnel")
          .key(series ?? "")
          .children(
            series !== undefined && h.strong.class("funnel-series").children(series),
            converted !== undefined
              ? h.div
                  .class("funnel-summary")
                  .children(
                    h.div
                      .class("funnel-total")
                      .children(
                        h.strong(rate(converted)),
                        h.span(format !== "percent" && h.b(amount(end), " of ", amount(start)), "Completed"),
                      ),
                    largest > 0 &&
                      h.div
                        .class("funnel-peak")
                        .children(
                          h.span("Largest drop"),
                          h.b(
                            loss(largest),
                            " ",
                            drops.length > 1 ? "each " : "",
                            "before",
                            " ",
                            drops.length === 1 ? "step" : "steps",
                            " ",
                            drops.join(", "),
                          ),
                        ),
                  )
              : h.small(
                  !ordered
                    ? "Values rise between steps. Showing amounts only."
                    : start === 0
                      ? "No entries. Conversion is undefined."
                      : "Conversion needs a value at both the first and last step.",
                ),
            h.ol.class("funnel-stages").children(
              steps.map((step, i) =>
                h.li.key(step.label).children(
                  h.div
                    .class("funnel-caption")
                    .children(
                      h.span.class("mono").children(String(i + 1).padStart(2, "0")),
                      h.span(step.name),
                      h.strong(amount(step.value)),
                    ),
                  h.div
                    .class("funnel-track")
                    .attr("aria-hidden", "true")
                    .children(
                      h.span.prop("style", css({ width: step.width * 100 + "%" })),
                      h.i.prop("style", css({ width: step.lostWidth * 100 + "%" })),
                    ),
                  i > 0 &&
                    ordered &&
                    h.div
                      .class("funnel-detail")
                      .children(
                        (format !== "percent" || start !== 100) && h.span(rate(step.overall), " of start"),
                        h.span(rate(step.advanced), " of previous"),
                        step.lost !== undefined &&
                          h.span.class("funnel-loss").children(loss(step.lost), " lost"),
                      ),
                  onDrill &&
                    step.value !== undefined &&
                    h.button
                      .attr("type", "button")
                      .attr(
                        "aria-label",
                        [series, step.label, amount(step.value), "Inspect people"]
                          .filter(Boolean)
                          .join(" · "),
                      )
                      .on(
                        "click",
                        handle(() => onDrill(step.label, series)),
                      ),
                ),
              ),
            ),
          )
      }),
    ),
    onDrill && h.small("Select a step to inspect people."),
  )
}
