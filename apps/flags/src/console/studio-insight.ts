import { type UI, type DomEvent, handle } from "./view"
import { Plus, X, ChartSpline, Funnel, Repeat2, Route, CalendarCheck, UsersRound } from "./icons"
import { filterOperators, type Insight } from "../core/insights"
import type { QuerySpec } from "../core/studio"
import "./studio-insight.css"

export const newTrend = (): Insight => ({
  kind: "trend",
  events: [""],
  days: 30,
  measure: "people",
  interval: "day",
})

// Only changing the analysis or view resets its presentation. Authors can
// keep a custom chart and unit while revising events, dates and filters.
export function displayChange(from: Insight, to: Insight): Partial<Pick<QuerySpec, "chart" | "format">> {
  if (
    to.kind === from.kind &&
    to.funnelView === from.funnelView &&
    to.retentionView === from.retentionView &&
    to.pathView === from.pathView
  )
    return {}
  switch (to.kind) {
    case "retention":
      return { chart: to.retentionView === "grid" ? "heatmap" : "line", format: "percent" }
    case "funnel":
      return {
        chart: to.funnelView === "trend" ? "line" : to.funnelView === "dropoff" ? "horizontal" : "funnel",
        format: to.funnelView === "trend" || to.funnelView === "conversion" ? "percent" : "number",
      }
    case "paths":
      return { chart: to.pathView === "journeys" ? "journey" : "flow", format: "number" }
    case "stickiness":
      return { chart: "bar", format: "number" }
    default:
      return { chart: "line", format: "number" }
  }
}

const options = [
  ["trend", ChartSpline, "Trend"],
  ["funnel", Funnel, "Funnel"],
  ["retention", Repeat2, "Retention"],
  ["paths", Route, "Paths"],
  ["stickiness", CalendarCheck, "Stickiness"],
  ["lifecycle", UsersRound, "Lifecycle"],
] as const
const help = {
  trend:
    "Event letters refer to counts in the same time period and breakdown. A ratio with a zero denominator is left blank.",
  retention:
    "Choose whether later returns also count toward each period. Only completed periods count. The starting event determines the cohort.",
  funnel:
    "People must complete steps in order within the window. Conversion uses the first step as the denominator. Drop-off counts people lost before the named step.",
  paths:
    "Follow consecutive events per person among the selected events. Transitions use the first event’s breakdown. The table includes both transitions and unique people.",
  stickiness: "Group people by the number of distinct periods in which they performed this event.",
  lifecycle:
    "New means first observed in the source. Returning people were active in the prior period. Resurrected people came back after a gap. Dormant marks the first inactive period.",
}
const propertyPattern = "[a-zA-Z0-9_$.\\-]{1,64}"
type Filter = NonNullable<Insight["filters"]>[number]

export function InsightBuilder(
  h: UI,
  {
    insight,
    change,
    suggestions,
    sources,
    sessionSources = ["events"],
  }: {
    insight: Insight
    change: (insight: Insight) => void
    suggestions: string[]
    sources: string[]
    sessionSources?: string[]
  },
) {
  const { kind, events, filters = [] } = insight
  const update = (patch: Partial<Insight>) => change({ ...insight, ...patch })
  const updateFilter = (index: number, patch: Partial<Filter>) =>
    update({ filters: filters.map((filter, i) => (i === index ? { ...filter, ...patch } : filter)) })
  const multiple = kind === "paths" || kind === "trend"
  const steps = kind === "funnel"
  function switchType(next: Insight["kind"]) {
    if (next === kind) return
    const { timezone, days, breakdown, secondBreakdown, filters, filterMode, source, asOf, interval } =
      insight
    const base = { timezone, days, breakdown, secondBreakdown, filters, filterMode, source, asOf, interval }
    change({
      ...base,
      kind: next,
      events:
        next === "funnel" || next === "retention"
          ? [events[0], events[1] ?? ""]
          : next === "paths"
            ? [...new Set(events)]
            : [events[0]],
      ...(next === "funnel" ? { windowHours: 24 } : {}),
      ...(next === "trend" ? { measure: "people" } : {}),
    })
  }
  function eventLabel(i: number) {
    if (steps) return "Step " + (i + 1)
    if (kind === "retention") return i === 0 ? "Starting event" : "Return event"
    if (kind === "trend" && events.length > 1) return "Event " + String.fromCharCode(65 + i)
    return events.length === 1 ? "Event" : "Event " + (i + 1)
  }
  return h.div.class("stack").children(
    h.div.class("studio-segment studio-insight-switch").children(
      options.map(([key, Icon, label]) =>
        h.button
          .attr("type", "button")
          .attr("aria-pressed", key === kind ? "true" : "false")
          .on(
            "click",
            handle(() => switchType(key)),
          )
          .key(key)
          .children(Icon(h), label),
      ),
    ),
    h.label(
      "Event source",
      h.select
        .value(insight.source ?? "events")
        .on(
          "change",
          handle((e) =>
            update({
              source: e.value,
              pathScope: sessionSources.includes(e.value) ? insight.pathScope : undefined,
            }),
          ),
        )
        .children(sources.map((name) => h.option.attr("value", name).key(name).children(name))),
    ),
    h.small("Visual insights use local tables. Open Queries to analyze the full Iceberg history."),
    h.div.class("studio-steps").children(
      h.datalist
        .attr("id", "studio-event-names")
        .children(suggestions.map((event) => h.option.attr("value", event).key(event))),
      events.map((event, i) =>
        h.div
          .class("inline bottom")
          .key(String(i))
          .children(
            h.label.class("grow").children(
              eventLabel(i),
              h.input
                .attr("list", "studio-event-names")
                .attr("placeholder", "Choose or enter an event")
                .attr("required", "")
                .attr("maxlength", "160")
                .value(event)
                .on(
                  "input",
                  handle((e) => update({ events: events.map((v, j) => (j === i ? e.value : v)) })),
                ),
            ),
            ((multiple && events.length > 1) || (steps && events.length > 2)) &&
              h.button
                .attr("type", "button")
                .attr("aria-label", "Remove " + eventLabel(i).toLowerCase())
                .class("icon ghost")
                .on(
                  "click",
                  handle(() => update({ events: events.filter((_, j) => j !== i), formula: undefined })),
                )
                .children(X(h)),
          ),
      ),
      ((steps && events.length < 5) || (multiple && events.length < 6)) &&
        h.button
          .class("start")
          .attr("type", "button")
          .on(
            "click",
            handle(() => update({ events: [...events, ""] })),
          )
          .children(Plus(h), steps ? "Add step" : "Add event"),
      kind === "trend" &&
        h.label(
          "Formula (optional)",
          h.input
            .value(insight.formula ?? "")
            .attr("maxlength", "160")
            .attr("placeholder", events.length > 1 ? "100 * B / A" : "A / 1000")
            .on(
              "input",
              handle((e) => update({ formula: e.value || undefined })),
            ),
        ),
    ),
    h.div.class("studio-fields").children(
      kind === "trend" && [
        h.label(
          "Count",
          h.select
            .value(insight.measure ?? "people")
            .on(
              "change",
              handle((e) => update({ measure: e.value as Insight["measure"] })),
            )
            .children(
              h.option.attr("value", "people").children("Unique people"),
              h.option.attr("value", "events").children("All events"),
            ),
        ),
        h.label(
          "Comparison",
          h.select
            .value(insight.compare ? "prior" : "none")
            .on(
              "change",
              handle((e) => update({ compare: e.value === "prior" })),
            )
            .children(
              h.option.attr("value", "none").children("None"),
              h.option.attr("value", "prior").children("Previous period"),
            ),
        ),
      ],
      kind === "paths" &&
        h.label(
          "Path analysis",
          h.select
            .value(insight.pathView ?? "pairs")
            .on(
              "change",
              handle((e) => update({ pathView: e.value as Insight["pathView"] })),
            )
            .children(
              h.option.attr("value", "pairs").children("Consecutive event pairs"),
              h.option.attr("value", "journeys").children("Journeys · first five steps"),
            ),
        ),
      kind === "paths" &&
        sessionSources.includes(insight.source ?? "events") &&
        h.label(
          "Connect steps",
          h.select
            .value(insight.pathScope ?? "person")
            .on(
              "change",
              handle((e) => update({ pathScope: e.value as Insight["pathScope"] })),
            )
            .children(
              h.option.attr("value", "person").children("Across sessions"),
              h.option.attr("value", "session").children("Within a recorded session"),
            ),
          insight.pathScope === "session" && h.small("Events without a session ID are excluded."),
        ),
      kind === "retention" && [
        h.label(
          "Count returns",
          h.select
            .value(insight.returnMode ?? "exact")
            .on(
              "change",
              handle((e) => update({ returnMode: e.value as Insight["returnMode"] })),
            )
            .children(
              h.option.attr("value", "exact").children("In the exact period"),
              h.option.attr("value", "onOrAfter").children("On or after the period"),
            ),
        ),
        h.label(
          "Retention view",
          h.select
            .value(insight.retentionView ?? "curve")
            .on(
              "change",
              handle((e) => update({ retentionView: e.value as Insight["retentionView"] })),
            )
            .children(
              h.option.attr("value", "curve").children("Return rate"),
              h.option.attr("value", "grid").children("Cohort grid"),
            ),
        ),
      ],
      steps &&
        h.label(
          "Funnel view",
          h.select
            .value(insight.funnelView ?? "steps")
            .on(
              "change",
              handle((e) =>
                update({
                  funnelView: e.value as Insight["funnelView"],
                  allHistory: e.value === "trend" ? false : insight.allHistory,
                }),
              ),
            )
            .children(
              h.option.attr("value", "steps").children("People at each step"),
              h.option.attr("value", "conversion").children("Conversion rate"),
              h.option.attr("value", "dropoff").children("Drop-off"),
              h.option.attr("value", "trend").children("Conversion over time"),
            ),
        ),
      h.label(
        "Time zone",
        h.select
          .value(insight.timezone ?? "UTC")
          .on(
            "change",
            handle((e) => update({ timezone: e.value as Insight["timezone"] })),
          )
          .children(
            h.option.attr("value", "UTC").children("UTC"),
            h.option.attr("value", "America/Chicago").children("America/Chicago"),
          ),
      ),
      steps &&
        insight.funnelView !== "trend" &&
        h.label(
          "History",
          h.select
            .value(insight.allHistory ? "all" : "days")
            .on(
              "change",
              handle((e) => update({ allHistory: e.value === "all" })),
            )
            .children(
              h.option.attr("value", "days").children("Recent days"),
              h.option.attr("value", "all").children("All available history"),
            ),
        ),
      h.label(
        "Lookback in days",
        h.input
          .attr("type", "number")
          .attr("min", "1")
          .attr("max", "90")
          .attr("required", "")
          .disabled(!!insight.allHistory)
          .value(String(insight.days || ""))
          .on(
            "input",
            handle((e) => update({ days: Number(e.value) })),
          ),
      ),
      h.label(
        "Through (UTC)",
        h.input
          .attr("type", "date")
          .attr("min", "1970-01-01")
          .attr("max", "9999-12-31")
          .value(insight.asOf === undefined ? "" : new Date(insight.asOf).toISOString().slice(0, 10))
          .prop("oninput", (e: DomEvent<HTMLInputElement>) =>
            update({ asOf: e.target.value ? e.target.valueAsNumber + 86400000 - 1 : undefined }),
          ),
      ),
      steps &&
        h.label(
          "Window in hours",
          h.input
            .attr("type", "number")
            .attr("min", "1")
            .attr("max", "8760")
            .attr("required", "")
            .value(String(insight.windowHours === 0 ? "" : (insight.windowHours ?? 24)))
            .on(
              "input",
              handle((e) => update({ windowHours: Number(e.value) })),
            ),
        ),
      kind !== "paths" &&
        (!steps || insight.funnelView === "trend") &&
        h.label(
          "Interval",
          h.select
            .value(insight.interval ?? "day")
            .on(
              "change",
              handle((e) => update({ interval: e.value as Insight["interval"] })),
            )
            .children(
              h.option.attr("value", "day").children("Day"),
              h.option.attr("value", "week").children("Week"),
            ),
        ),
      h.label(
        "Breakdown",
        h.input
          .attr("pattern", propertyPattern)
          .value(insight.breakdown ?? "")
          .attr("placeholder", "Property, e.g. plan")
          .on(
            "input",
            handle((e) =>
              update({
                breakdown: e.value || undefined,
                secondBreakdown: e.value ? insight.secondBreakdown : undefined,
              }),
            ),
          ),
      ),
      insight.breakdown &&
        h.label(
          "Then by",
          h.input
            .attr("pattern", propertyPattern)
            .value(insight.secondBreakdown ?? "")
            .attr("placeholder", "Another property")
            .on(
              "input",
              handle((e) => update({ secondBreakdown: e.value || undefined })),
            ),
        ),
    ),
    h.small(
      kind === "paths" && insight.pathView === "journeys"
        ? "Follow up to five selected events in order, including repeats. Each journey starts with the first matching event in the time range. Breakdowns use that event."
        : help[kind],
      insight.compare && " Prior calendar dates align with the selected dates. Today may be incomplete.",
      insight.interval === "week" && kind !== "paths" && " Weeks begin on Sunday.",
    ),
    filters.length > 1 &&
      h.label(
        "Match",
        h.select
          .value(insight.filterMode ?? "all")
          .on(
            "change",
            handle((e) => update({ filterMode: e.value as Insight["filterMode"] })),
          )
          .children(
            h.option.attr("value", "all").children("All filters"),
            h.option.attr("value", "any").children("Any filter"),
          ),
      ),
    filters.map((filter, i) =>
      h.div
        .class("inline bottom studio-property")
        .key(String(i))
        .children(
          h.label.class("grow").children(
            "Property",
            h.input
              .attr("required", "")
              .value(filter.property)
              .attr("pattern", propertyPattern)
              .on(
                "input",
                handle((e) => updateFilter(i, { property: e.value })),
              ),
          ),
          h.label.class("grow").children(
            "Condition",
            h.select
              .value(filter.op ?? "eq")
              .on(
                "change",
                handle((e) => updateFilter(i, { op: e.value as Filter["op"] })),
              )
              .children(
                Object.entries(filterOperators).map(([key, label]) =>
                  h.option.attr("value", key).key(key).children(label),
                ),
              ),
          ),
          filter.op !== "set" &&
            filter.op !== "unset" &&
            h.label.class("grow").children(
              "Value",
              h.input
                .attr("required", "")
                .value(filter.value)
                .attr("maxlength", "160")
                .on(
                  "input",
                  handle((e) => updateFilter(i, { value: e.value })),
                ),
            ),
          h.button
            .attr("type", "button")
            .class("icon ghost")
            .attr("aria-label", "Remove filter " + (i + 1))
            .on(
              "click",
              handle(() => update({ filters: filters.filter((_, j) => j !== i) })),
            )
            .children(X(h)),
        ),
    ),
    filters.length < 5 &&
      h.button
        .class("start")
        .attr("type", "button")
        .on(
          "click",
          handle(() => update({ filters: [...filters, { property: "", value: "" }] })),
        )
        .children(Plus(h), "Filter all events"),
  )
}
