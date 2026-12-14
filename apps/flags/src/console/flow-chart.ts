import { css, group as children, type UI } from "./view"
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import { ChartData, ChartEvents } from "./chart-schema"
import { formatted } from "./chart-format"
import { flowLayout, flowSegments, type Link, type Side } from "./flow-layout"
import "./flow-chart.css"

const FlowState = Schema.Struct({
  view: Schema.Literals(["flow", "matrix"]),
  series: Schema.optional(Schema.String),
  selected: Schema.optional(Schema.String),
  hover: Schema.optional(
    Schema.Struct({ side: Schema.Literals(["source", "target", "label"]), name: Schema.String }),
  ),
})
export type FlowState = typeof FlowState.Type
const FlowMessage = UiSchema.TaggedEnum({
  ChoseView: { view: FlowState.fields.view },
  SelectedSegment: { series: Schema.String },
  FocusedTransition: { side: Schema.Literals(["source", "target", "label"]), name: Schema.String },
  LeftTransition: {},
  SelectedTransition: { label: Schema.String },
  ClickedPeople: { label: Schema.String, segment: Schema.NullOr(Schema.String) },
})
const colors = ["#174d68", "#ca5925", "#128378", "#9365a0", "#b18129", "#457eb5"]
const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 })
const share = (n: number) => (n < 0.0005 ? "<0.1%" : n >= 0.9995 && n < 1 ? ">99.9%" : percent.format(n))
const transitions = (n: number) => n.toLocaleString() + (n === 1 ? " transition" : " transitions")
const headcount = (n: number) => n.toLocaleString() + (n === 1 ? " person" : " people")
const strength = ["#f0f6f3", "#d5ece6", "#a7d9cd", "#71bfad", "#20766a", "#0b514d"]

export const FlowChart = Html.component({
  name: "FlowChart",
  props: Schema.Struct({ ...ChartData.fields, initial: Schema.optional(FlowState) }),
  model: FlowState,
  message: FlowMessage,
  events: ChartEvents,
}).make({
  init: ({ props }) => props.initial ?? { view: "flow" },
  update: {
    ChoseView: ($, { view }) => $.evolve({ view, hover: undefined }),
    SelectedSegment: ($, { series }) => ({ view: $.model.view, series }),
    FocusedTransition: ($, { side, name }) => $.evolve({ hover: { side, name } }),
    LeftTransition: ($) => $.evolve({ hover: undefined }),
    SelectedTransition: ($, { label }) => $.evolve({ selected: label, hover: undefined }),
    ClickedPeople: ($, { label, segment }) => $.emit(ChartEvents.RequestedPeople({ label, segment })),
  },
  view: (h, state) => {
    const { rows, columns, truncated, drill } = h.props
    if (!rows.length) return h.p("No transitions match this query.")
    const groups = flowSegments(rows, columns)
    if (!groups)
      return h.p("For a flow, return source, target and value with one positive count per pair and series.")
    const group = groups.find((g) => g.series === state.series) ?? groups[0]
    const layout = flowLayout(group)
    const { links, total, series } = group
    // Keep the same event color across segments even if a source changes rank.
    const names = [...new Set(groups.flatMap((g) => g.links.map((link) => link.source)))].sort()
    const color = (source: string) => colors[names.indexOf(source) % colors.length]
    const { hover, view } = state
    const current =
      links.find((p) => hover && p[hover.side] === hover.name) ??
      links.find((p) => p.label === state.selected) ??
      links[0]
    const trace = (side: Side | "label", name: string) => FlowMessage.FocusedTransition({ side, name })
    const reset = FlowMessage.LeftTransition()
    const choose = (label: string) => FlowMessage.SelectedTransition({ label })
    const outgoing = (link: Link) => link.value / layout!.sources.find((s) => s.name === link.source)!.count

    function endpoints(
      h: UI<typeof FlowMessage.Type>,
      side: Side,
      nodes: NonNullable<typeof layout>["sources"],
    ) {
      return h.div.class("flow-nodes " + side).children(
        nodes.map(({ name, y, size, count }) => {
          const best = links.find((link) => link[side] === name)!
          return h.button
            .attr("type", "button")
            .prop("style", css({ top: y + size / 2 + "px", height: Math.max(size, 54) + "px" }))
            .class(current[side] === name ? "flow-active" : "")
            .attr("title", name + " · " + transitions(count))
            .attr(
              "aria-label",
              "Select top transition " +
                (side === "source" ? "from " : "to ") +
                name +
                " · " +
                transitions(count),
            )
            .on("pointerenter", () => trace(side, name))
            .on("pointerleave", reset)
            .on("focus", () => trace(side, name))
            .on("blur", reset)
            .on("click", () => choose(best.label))
            .key(name)
            .children(
              h.span(name),
              h.strong(formatted(count, "number", count >= 10000)),
              h.i.prop(
                "style",
                css({
                  height: size + "px",
                  background: side === "source" ? color(name) : "#17465e",
                }),
              ),
            )
        }),
      )
    }

    return h.div.class("studio-flow").children(
      h.div.class("flow-toolbar").children(
        h.strong(transitions(total)),
        h.div
          .class("studio-segment")
          .attr("role", "group")
          .attr("aria-label", "Path view")
          .children(
            h.button
              .attr("type", "button")
              .attr("aria-pressed", view === "flow" ? "true" : "false")
              .on("click", FlowMessage.ChoseView({ view: "flow" }))
              .children("Flow"),
            h.button
              .attr("type", "button")
              .attr("aria-pressed", view === "matrix" ? "true" : "false")
              .on("click", FlowMessage.ChoseView({ view: "matrix" }))
              .children("Matrix"),
          ),
      ),
      series !== undefined &&
        h.select
          .attr("aria-label", "Path breakdown")
          .value(series)
          .on("change", ({ value }) => FlowMessage.SelectedSegment({ series: value }))
          .children(
            groups.map((g) =>
              h.option
                .attr("value", g.series)
                .key(String(g.series ?? ""))
                .children(g.series || "(empty)", " · ", transitions(g.total)),
            ),
          ),
      truncated &&
        h.small
          .attr("role", "status")
          .children("Partial results. Counts and shares include only returned pairs."),
      !layout
        ? h.p("Narrow this series to at most 12 events per side to draw the flow.")
        : children(
            view === "flow"
              ? h.div
                  .attr("role", "group")
                  .attr("aria-label", "Transitions between consecutive events")
                  .children(
                    h.div.class("flow-heading").children(h.span("From"), h.span("Next event")),
                    h.div
                      .class("flow-canvas")
                      .prop("style", css({ height: layout.height + "px" }))
                      .children(
                        endpoints(h, "source", layout.sources),
                        h.svg
                          .attr("width", "100%")
                          .attr("height", String(layout.height))
                          .attr("viewBox", "0 0 100 " + layout.height)
                          .attr("preserveAspectRatio", "none")
                          .attr("aria-hidden", "true")
                          .children(
                            layout.ribbons.map(({ link, d }) =>
                              h.path
                                .attr("d", d)
                                .attr("fill", color(link.source))
                                .attr(
                                  "opacity",
                                  String(
                                    hover
                                      ? link[hover.side] === hover.name
                                        ? 0.8
                                        : 0.12
                                      : link === current
                                        ? 0.75
                                        : 0.35,
                                  ),
                                )
                                .on("pointerenter", () => trace("label", link.label))
                                .on("pointerleave", reset)
                                .on("click", () => choose(link.label))
                                .key(link.label)
                                .children(
                                  h
                                    .el("title")
                                    .children(
                                      link.label +
                                        " · " +
                                        transitions(link.value) +
                                        " · " +
                                        share(outgoing(link)) +
                                        " from " +
                                        link.source,
                                    ),
                                ),
                            ),
                          ),
                        endpoints(h, "target", layout.targets),
                      ),
                  )
              : h.div.class("flow-matrix").children(
                  h.table(
                    h.caption("Transitions and share of each row"),
                    h.thead(
                      h.tr(
                        h.th.attr("scope", "col").children("From ↓", h.br, "To →"),
                        layout.targets.map((node) =>
                          h.th.attr("scope", "col").key(node.name).children(node.name),
                        ),
                      ),
                    ),
                    h.tbody(
                      layout.sources.map((source) =>
                        h.tr.key(source.name).children(
                          h.th.attr("scope", "row").children(source.name),
                          layout.targets.map((target) => {
                            const link = links.find(
                              (p) => p.source === source.name && p.target === target.name,
                            )
                            if (!link) return h.td.key(target.name).children("—")
                            const ratio = link.value / source.count
                            const shade = Math.min(5, Math.floor(ratio * 6))
                            return h.td.key(target.name).children(
                              h.button
                                .attr("type", "button")
                                .attr("aria-pressed", link === current ? "true" : "false")
                                .attr(
                                  "aria-label",
                                  link.label + " · " + transitions(link.value) + " · " + share(ratio),
                                )
                                .prop(
                                  "style",
                                  css({
                                    background: strength[shade],
                                    color: shade > 3 ? "white" : "var(--ink)",
                                  }),
                                )
                                .on("click", () => choose(link.label))
                                .children(h.strong(link.value.toLocaleString()), h.span(share(ratio))),
                            )
                          }),
                        ),
                      ),
                    ),
                  ),
                ),
            h.div.class("flow-detail").children(
              h.div.class("inline").children(
                h.select
                  .attr("aria-label", "Selected transition")
                  .value(current.label)
                  .on("change", ({ value }) => choose(value))
                  .children(
                    links.map((link) =>
                      h.option.attr("value", link.label).key(link.label).children(link.label),
                    ),
                  ),
                drill &&
                  h.button
                    .attr("type", "button")
                    .on("click", FlowMessage.ClickedPeople({ label: current.label, segment: series ?? null }))
                    .children("People"),
              ),
              h.small
                .attr("aria-live", "polite")
                .children(
                  h.strong(transitions(current.value)),
                  " · " + share(outgoing(current)) + " from " + current.source,
                  current.people != null && " · " + headcount(current.people),
                ),
            ),
          ),
    )
  },
})
