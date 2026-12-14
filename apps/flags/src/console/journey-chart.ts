import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Schema } from "effect"
import type { Row } from "../core/studio"
import type { Markup } from "./jsx-runtime"
import { journeyTrees, layers, rankedChildren } from "./journey-model"
import { count, percent } from "./ui"
import "./journey-chart.css"

type Props = {
  rows: Row[]
  columns: string[]
  truncated?: boolean
  onDrill?: (label: string, series?: string) => void
}
const Path = Schema.Array(Schema.String)
const Model = Schema.Struct({ path: Path, segment: Schema.NullOr(Schema.String) })
const Message = UiSchema.TaggedEnum({
  FocusedBranch: { path: Path },
  SelectedSegment: { segment: Schema.String },
  ClickedPeople: { label: Schema.String, segment: Schema.NullOr(Schema.String) },
})
const Events = UiSchema.TaggedEnum({
  RequestedPeople: { label: Schema.String, segment: Schema.NullOr(Schema.String) },
})
const palette = ["#194761", "#12756c", "#b54917", "#74578b", "#395e94", "#785516"]

const Journey = Html.component({
  name: "Journey",
  props: Schema.declare<Props>(
    (p): p is Props => !!p && typeof p === "object" && "rows" in p && Array.isArray(p.rows),
  ),
  model: Model,
  message: Message,
  events: Events,
}).make({
  init: () => ({ path: [], segment: null }),
  update: {
    FocusedBranch: ({ model }, { path }) => ({ ...model, path }),
    SelectedSegment: (_, { segment }) => ({ segment, path: [] }),
    ClickedPeople: ($, { label, segment }) => $.emit(Events.RequestedPeople({ label, segment })),
  },
  view: (h, model) => {
    const { rows, columns, truncated, onDrill } = h.props
    if (!rows.length) return h.p("No journeys match this query.")
    const grouped = columns.includes("series")
    const groups = journeyTrees(rows, grouped)
    if (!groups)
      return h.p(
        "Use the Journeys analysis or return a JSON array of up to five events as label and a positive journey count as value.",
      )
    const segment =
      model.segment !== null && groups.has(model.segment) ? model.segment : groups.keys().next().value!
    const root = groups.get(segment)!
    let focus = root
    for (const step of model.path) {
      const child = focus.children.get(step)
      if (!child) break
      focus = child
    }
    const colors = new Map<string, string>()
    const color = (name: string) => {
      if (!colors.has(name)) colors.set(name, palette[colors.size % palette.length])
      return colors.get(name)!
    }
    // Assign colors before zooming so the same event keeps its color in
    // every branch and breakdown, including when the root is offscreen.
    for (const group of groups.values()) {
      for (const level of layers(group)) {
        for (const { node, stop } of level) if (!stop) color(node.path.at(-1)!)
      }
    }
    const levels = layers(focus)
    const path = focus.path
    const ended = focus.ended
    const units = (n: number) => count(n) + (n === 1 ? " journey" : " journeys")
    const pick = (path: readonly string[]) => Message.FocusedBranch({ path })
    return h.div.class("journey-chart").children(
      h.div.class("between studio-wrap").children(
        h.strong(units(focus.count)),
        grouped &&
          h.select
            .attr("aria-label", "Journey breakdown")
            .value(segment)
            .on("change", ({ value }) => Message.SelectedSegment({ segment: value }))
            .children(
              [...groups].map(([name, group]) =>
                h.option
                  .key(name)
                  .attr("value", name)
                  .children((name || "(empty)") + " · " + count(group.count)),
              ),
            ),
        path.length > 0 && h.span(percent(focus.count / root.count) + " of all in this group"),
      ),
      truncated &&
        h.small.attr("role", "status").children("Partial results. Shares use only the returned journeys."),
      h.div
        .class("journey-crumbs")
        .attr("role", "group")
        .attr("aria-label", "Journey steps")
        .children(
          h.button
            .attr("type", "button")
            .disabled(!path.length)
            .on("click", pick([]))
            .children("All journeys"),
          path.map((event, i) =>
            h.button
              .key(String(i))
              .attr("type", "button")
              .disabled(i === path.length - 1)
              .on("click", pick(path.slice(0, i + 1)))
              .children(event),
          ),
        ),
      levels.length > 0 &&
        h.div.class("journey-icicle").children(
          levels.map((level, i) =>
            h.div
              .key(String(i))
              .class("journey-layer")
              .children(
                h.span.class("mono").children(String(path.length + i + 1).padStart(2, "0")),
                h.div.children(
                  level.map(({ node, left, share, stop }) => {
                    const name = stop ? "End" : node.path.at(-1)!
                    const size = stop ? node.ended!.count : node.count
                    const text =
                      (stop ? "End after " : "") +
                      node.path.join(" → ") +
                      " · " +
                      units(size) +
                      " · " +
                      percent(share)
                    // Small strips are reachable via the full-sized branch list below.
                    const cell =
                      stop || share < 0.04
                        ? h.span
                        : h.button
                            .attr("type", "button")
                            .attr("aria-label", "Explore " + text)
                            .on("click", pick(node.path))
                    return cell
                      .class("journey-cell", stop && "journey-end")
                      .attr("title", text)
                      .prop(
                        "style",
                        "left:" +
                          100 * left +
                          "%;width:" +
                          100 * share +
                          "%;--branch:" +
                          color(node.path.at(-1)!),
                      )
                      .children(h.span(name), h.b(count(size)))
                  }),
                ),
              ),
          ),
        ),
      h.div.class("journey-choices").children(
        h.small(
          path.length === 5
            ? "First five events"
            : !path.length
              ? "Starting event"
              : focus.children.size
                ? "Next event"
                : "End of observed journey",
        ),
        rankedChildren(focus).map((child) => {
          const event = child.path.at(-1)!
          return h.button
            .key(event)
            .attr("type", "button")
            .on("click", pick(child.path))
            .children(
              h.i.prop("style", "background:" + color(event)),
              h.span(event),
              h.b(count(child.count)),
              h.span(percent(child.count / focus.count)),
              h.span("›"),
            )
        }),
        ended &&
          h.div.class("journey-finish").children(
            h.span(
              units(ended.count) +
                (path.length === 5 ? " at this depth" : " ended here") +
                (ended.people != null
                  ? " · " + count(ended.people) + (ended.people === 1 ? " person" : " people")
                  : ""),
            ),
            onDrill &&
              h.button
                .attr("type", "button")
                .on("click", Message.ClickedPeople({ label: ended.label, segment: grouped ? segment : null }))
                .children("People"),
          ),
      ),
      h.small(
        "First five selected events per journey. Each band shows one step. Choose an event to focus on its branch.",
      ),
    )
  },
})

export function JourneyChart(props: Props): Markup {
  return (h, key) =>
    Journey(h, {
      key,
      props,
      onEmit: ({ label, segment }) => {
        props.onDrill?.(label, segment ?? undefined)
        return undefined
      },
    })
}
