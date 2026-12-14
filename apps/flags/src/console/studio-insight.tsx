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

export function InsightBuilder({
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
}) {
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
  return (
    <div className="stack">
      <div className="studio-segment studio-insight-switch">
        {options.map(([key, Icon, label]) => (
          <button type="button" key={key} aria-pressed={key === kind} onClick={() => switchType(key)}>
            <Icon />
            {label}
          </button>
        ))}
      </div>
      <label>
        Event source
        <select
          value={insight.source ?? "events"}
          onChange={(e) =>
            update({
              source: e.target.value,
              pathScope: sessionSources.includes(e.target.value) ? insight.pathScope : undefined,
            })
          }
        >
          {sources.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <small>Visual insights use local tables. Open Queries to analyze the full Iceberg history.</small>
      <div className="studio-steps">
        <datalist id="studio-event-names">
          {suggestions.map((event) => (
            <option key={event} value={event} />
          ))}
        </datalist>
        {events.map((event, i) => (
          <div className="inline bottom" key={i}>
            <label className="grow">
              {eventLabel(i)}
              <input
                list="studio-event-names"
                placeholder="Choose or enter an event"
                required
                maxLength={160}
                value={event}
                onChange={(e) => update({ events: events.map((v, j) => (j === i ? e.target.value : v)) })}
              />
            </label>
            {((multiple && events.length > 1) || (steps && events.length > 2)) && (
              <button
                type="button"
                aria-label={"Remove " + eventLabel(i).toLowerCase()}
                className="icon ghost"
                onClick={() => update({ events: events.filter((_, j) => j !== i), formula: undefined })}
              >
                <X />
              </button>
            )}
          </div>
        ))}
        {((steps && events.length < 5) || (multiple && events.length < 6)) && (
          <button className="start" type="button" onClick={() => update({ events: [...events, ""] })}>
            <Plus />
            {steps ? "Add step" : "Add event"}
          </button>
        )}
        {kind === "trend" && (
          <label>
            Formula (optional)
            <input
              value={insight.formula ?? ""}
              maxLength={160}
              placeholder={events.length > 1 ? "100 * B / A" : "A / 1000"}
              onChange={(e) => update({ formula: e.target.value || undefined })}
            />
          </label>
        )}
      </div>
      <div className="studio-fields">
        {kind === "trend" && (
          <>
            <label>
              Count
              <select
                value={insight.measure ?? "people"}
                onChange={(e) => update({ measure: e.target.value as Insight["measure"] })}
              >
                <option value="people">Unique people</option>
                <option value="events">All events</option>
              </select>
            </label>
            <label>
              Comparison
              <select
                value={insight.compare ? "prior" : "none"}
                onChange={(e) => update({ compare: e.target.value === "prior" })}
              >
                <option value="none">None</option>
                <option value="prior">Previous period</option>
              </select>
            </label>
          </>
        )}
        {kind === "paths" && (
          <label>
            Path analysis
            <select
              value={insight.pathView ?? "pairs"}
              onChange={(e) => update({ pathView: e.target.value as Insight["pathView"] })}
            >
              <option value="pairs">Consecutive event pairs</option>
              <option value="journeys">Journeys · first five steps</option>
            </select>
          </label>
        )}
        {kind === "paths" && sessionSources.includes(insight.source ?? "events") && (
          <label>
            Connect steps
            <select
              value={insight.pathScope ?? "person"}
              onChange={(e) => update({ pathScope: e.target.value as Insight["pathScope"] })}
            >
              <option value="person">Across sessions</option>
              <option value="session">Within a recorded session</option>
            </select>
            {insight.pathScope === "session" && <small>Events without a session ID are excluded.</small>}
          </label>
        )}
        {kind === "retention" && (
          <>
            <label>
              Count returns
              <select
                value={insight.returnMode ?? "exact"}
                onChange={(e) => update({ returnMode: e.target.value as Insight["returnMode"] })}
              >
                <option value="exact">In the exact period</option>
                <option value="onOrAfter">On or after the period</option>
              </select>
            </label>
            <label>
              Retention view
              <select
                value={insight.retentionView ?? "curve"}
                onChange={(e) => update({ retentionView: e.target.value as Insight["retentionView"] })}
              >
                <option value="curve">Return rate</option>
                <option value="grid">Cohort grid</option>
              </select>
            </label>
          </>
        )}
        {steps && (
          <label>
            Funnel view
            <select
              value={insight.funnelView ?? "steps"}
              onChange={(e) =>
                update({
                  funnelView: e.target.value as Insight["funnelView"],
                  allHistory: e.target.value === "trend" ? false : insight.allHistory,
                })
              }
            >
              <option value="steps">People at each step</option>
              <option value="conversion">Conversion rate</option>
              <option value="dropoff">Drop-off</option>
              <option value="trend">Conversion over time</option>
            </select>
          </label>
        )}
        <label>
          Time zone
          <select
            value={insight.timezone ?? "UTC"}
            onChange={(e) => update({ timezone: e.target.value as Insight["timezone"] })}
          >
            <option value="UTC">UTC</option>
            <option value="America/Chicago">America/Chicago</option>
          </select>
        </label>
        {steps && insight.funnelView !== "trend" && (
          <label>
            History
            <select
              value={insight.allHistory ? "all" : "days"}
              onChange={(e) => update({ allHistory: e.target.value === "all" })}
            >
              <option value="days">Recent days</option>
              <option value="all">All available history</option>
            </select>
          </label>
        )}
        <label>
          Lookback in days
          <input
            type="number"
            min={1}
            max={90}
            required
            disabled={!!insight.allHistory}
            value={insight.days || ""}
            onChange={(e) => update({ days: Number(e.target.value) })}
          />
        </label>
        <label>
          Through (UTC)
          <input
            type="date"
            min="1970-01-01"
            max="9999-12-31"
            value={insight.asOf === undefined ? "" : new Date(insight.asOf).toISOString().slice(0, 10)}
            onChange={(e) =>
              update({ asOf: e.target.value ? e.target.valueAsNumber + 86400000 - 1 : undefined })
            }
          />
        </label>
        {steps && (
          <label>
            Window in hours
            <input
              type="number"
              min={1}
              max={8760}
              required
              value={insight.windowHours === 0 ? "" : (insight.windowHours ?? 24)}
              onChange={(e) => update({ windowHours: Number(e.target.value) })}
            />
          </label>
        )}
        {kind !== "paths" && (!steps || insight.funnelView === "trend") && (
          <label>
            Interval
            <select
              value={insight.interval ?? "day"}
              onChange={(e) => update({ interval: e.target.value as Insight["interval"] })}
            >
              <option value="day">Day</option>
              <option value="week">Week</option>
            </select>
          </label>
        )}
        <label>
          Breakdown
          <input
            pattern={propertyPattern}
            value={insight.breakdown ?? ""}
            placeholder="Property, e.g. plan"
            onChange={(e) =>
              update({
                breakdown: e.target.value || undefined,
                secondBreakdown: e.target.value ? insight.secondBreakdown : undefined,
              })
            }
          />
        </label>
        {insight.breakdown && (
          <label>
            Then by
            <input
              pattern={propertyPattern}
              value={insight.secondBreakdown ?? ""}
              placeholder="Another property"
              onChange={(e) => update({ secondBreakdown: e.target.value || undefined })}
            />
          </label>
        )}
      </div>
      <small>
        {kind === "paths" && insight.pathView === "journeys"
          ? "Follow up to five selected events in order, including repeats. Each journey starts with the first matching event in the time range. Breakdowns use that event."
          : help[kind]}
        {insight.compare && " Prior calendar dates align with the selected dates. Today may be incomplete."}
        {insight.interval === "week" && kind !== "paths" && " Weeks begin on Sunday."}
      </small>
      {filters.length > 1 && (
        <label>
          Match
          <select
            value={insight.filterMode ?? "all"}
            onChange={(e) => update({ filterMode: e.target.value as Insight["filterMode"] })}
          >
            <option value="all">All filters</option>
            <option value="any">Any filter</option>
          </select>
        </label>
      )}
      {filters.map((filter, i) => (
        <div className="inline bottom studio-property" key={i}>
          <label className="grow">
            Property
            <input
              required
              value={filter.property}
              pattern={propertyPattern}
              onChange={(e) => updateFilter(i, { property: e.target.value })}
            />
          </label>
          <label className="grow">
            Condition
            <select
              value={filter.op ?? "eq"}
              onChange={(e) => updateFilter(i, { op: e.target.value as Filter["op"] })}
            >
              {Object.entries(filterOperators).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {filter.op !== "set" && filter.op !== "unset" && (
            <label className="grow">
              Value
              <input
                required
                value={filter.value}
                maxLength={160}
                onChange={(e) => updateFilter(i, { value: e.target.value })}
              />
            </label>
          )}
          <button
            type="button"
            className="icon ghost"
            aria-label={"Remove filter " + (i + 1)}
            onClick={() => update({ filters: filters.filter((_, j) => j !== i) })}
          >
            <X />
          </button>
        </div>
      ))}
      {filters.length < 5 && (
        <button
          className="start"
          type="button"
          onClick={() => update({ filters: [...filters, { property: "", value: "" }] })}
        >
          <Plus />
          Filter all events
        </button>
      )}
    </div>
  )
}
