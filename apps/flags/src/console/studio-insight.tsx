import { Plus, X, ChartSpline, Funnel, Repeat2 } from "lucide-react"
import type { Insight } from "../core/insights"

export const newTrend = (): Insight => ({
  kind: "trend",
  events: [""],
  days: 30,
  measure: "people",
  interval: "day",
})

export function InsightBuilder({
  insight,
  change,
  suggestions,
  sources,
}: {
  insight: Insight
  change: (insight: Insight) => void
  suggestions: string[]
  sources: string[]
}) {
  const { kind, events, filters = [] } = insight
  const update = (patch: Partial<Insight>) => change({ ...insight, ...patch })
  function switchType(next: Insight["kind"]) {
    if (next === kind) return
    const { days, breakdown, filters, source, asOf } = insight
    const base = {
      timezone: insight.timezone,
      days,
      breakdown,
      filters,
      source,
      asOf,
      events: [events[0], events[1] ?? ""],
    }
    if (next === "trend") change({ ...newTrend(), ...base, events: [events[0]] })
    if (next === "funnel") change({ ...base, kind: "funnel", windowHours: 24 })
    if (next === "retention") change({ ...base, kind: "retention", interval: "day" })
  }
  const propertyPattern = "[a-zA-Z0-9_$.\\-]{1,64}"
  return (
    <div className="stack">
      <div className="studio-segment">
        {(
          [
            ["trend", ChartSpline, "Trend"],
            ["funnel", Funnel, "Funnel"],
            ["retention", Repeat2, "Retention"],
          ] as const
        ).map(([key, Icon, label]) => (
          <button type="button" key={key} aria-pressed={key === kind} onClick={() => switchType(key)}>
            <Icon />
            {label}
          </button>
        ))}
      </div>
      <label>
        Event source
        <select value={insight.source ?? "events"} onChange={(e) => update({ source: e.target.value })}>
          {sources.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <div className="studio-steps">
        <datalist id="studio-event-names">
          {suggestions.map((event) => (
            <option key={event} value={event} />
          ))}
        </datalist>
        {events.map((event, i) => (
          <div className="inline bottom" key={i}>
            <label className="grow">
              {kind === "trend"
                ? "Event"
                : kind === "retention"
                  ? i === 0
                    ? "Starting event"
                    : "Return event"
                  : "Step " + (i + 1)}
              <input
                list="studio-event-names"
                placeholder="Choose or enter an event"
                required
                maxLength={160}
                value={event}
                onChange={(e) => update({ events: events.map((v, j) => (j === i ? e.target.value : v)) })}
              />
            </label>
            {events.length > 2 && (
              <button
                type="button"
                aria-label={"Remove step " + (i + 1)}
                className="icon ghost"
                onClick={() => update({ events: events.filter((_, j) => j !== i) })}
              >
                <X />
              </button>
            )}
          </div>
        ))}
        {kind === "funnel" && events.length < 5 && (
          <button className="start" type="button" onClick={() => update({ events: [...events, ""] })}>
            <Plus />
            Add step
          </button>
        )}
      </div>
      <div className="studio-fields">
        {kind === "trend" && (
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
        {kind === "funnel" && (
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
        {kind === "funnel" ? (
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
        ) : (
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
            onChange={(e) => update({ breakdown: e.target.value || undefined })}
          />
        </label>
      </div>
      <small>
        {kind === "trend"
          ? "Includes today in UTC."
          : kind === "funnel"
            ? "People must complete steps in order within the window. The first step determines their breakdown."
            : "Each point shows the percentage of eligible people who returned in that period. The starting event determines their breakdown."}
        {insight.interval === "week" && " Weeks begin on Sunday in UTC."}
      </small>
      {filters.map((filter, i) => (
        <div className="inline bottom" key={i}>
          <label className="grow">
            Property
            <input
              required
              value={filter.property}
              pattern={propertyPattern}
              onChange={(e) =>
                update({ filters: filters.map((f, j) => (j === i ? { ...f, property: e.target.value } : f)) })
              }
            />
          </label>
          <label className="grow">
            Equals
            <input
              required
              value={filter.value}
              maxLength={160}
              onChange={(e) =>
                update({ filters: filters.map((f, j) => (j === i ? { ...f, value: e.target.value } : f)) })
              }
            />
          </label>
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
