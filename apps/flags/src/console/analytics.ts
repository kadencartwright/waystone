import { css, group, type UI, type DomEvent, handle } from "./view"
import { Effect } from "effect"
import { screen } from "./screen"
import { RefreshCw, Search } from "./icons"
import type { Config } from "../core/types"
import { request, getResource, type Session } from "./api"
import { Alert, Heading, Toggle, count } from "./ui"
import "./analytics.css"

type Activity = {
  totals: { calls: number; subjects: number; decisions: number }
  breakdown: Array<{ flag: string; variant: string; subjects: number; decisions: number; served: number }>
  timeline: Array<{ day: string; subjects: number; decisions: number }>
  recent: Array<{
    id: number
    recorded: number
    version: number
    source: string
    subject: string
    flag: string
    variant: string
    rule?: string
    reason: string
    experiment?: string
  }>
}

function Chart(h: UI, { timeline, days }: { timeline: Activity["timeline"]; days: number }) {
  const max = Math.max(1, ...timeline.map((d) => d.decisions))
  const end = new Date().toISOString().slice(0, 10)
  const buckets = Array.from({ length: days }, (_, i) =>
    new Date(Date.parse(end) - (days - i - 1) * 86400000).toISOString().slice(0, 10),
  )
  return h.div.class("stack").children(
    h.h3("Recorded decisions per UTC day"),
    h.div.class("history-chart").children(
      buckets.map((day) => {
        const entry = timeline.find((d) => d.day === day)
        const n = entry?.decisions ?? 0
        const label = day + " · " + count(n) + " decisions · " + count(entry?.subjects ?? 0) + " subjects"
        return h.div
          .attr("tabindex", "0")
          .attr("aria-label", label)
          .attr("title", label)
          .prop("style", css({ height: Math.max(1, (100 * n) / max) + "%" }))
          .key(day)
          .children(days <= 7 && n > 0 && h.small(count(n)))
      }),
    ),
    h.div.class("between").children(h.small(buckets[0]), h.small(end)),
  )
}
export const Analytics = screen(
  "Analytics",
  ({
    draft,
  }: {
    admin: boolean
    session: Session
    draft: Config
    update: (config: Config) => void
    readOnly: boolean
  }) => {
    const filters = { key: "", subjectId: "", days: 7 }
    const query = filters
    const live = false
    const report = undefined as Activity | undefined
    const error = ""
    const busy = false
    const rate = String((draft.analytics?.sampleRate ?? 0) / 100)
    const days = String(draft.analytics?.retentionDays ?? 7)
    const saved = false
    return { filters, query, live, report, error, busy, rate, days, saved }
  },
  (ui, { session, draft, update, readOnly, admin }) => {
    const [filters, setFilters] = ui.bind("filters")
    const [query, run] = ui.bind("query")
    const [live, toggle] = ui.bind("live")
    const [report, setReport] = ui.bind("report")
    const [error, setError] = ui.bind("error")
    const [busy, setBusy] = ui.bind("busy")
    const [rate, setRate] = ui.bind("rate")
    const [days, setDays] = ui.bind("days")
    const [saved, setSaved] = ui.bind("saved")
    ui.observe(
      "sampling-settings",
      () => {
        setRate(String((draft.analytics?.sampleRate ?? 0) / 100))
        setDays(String(draft.analytics?.retentionDays ?? 7))
      },
      [draft.analytics],
    )
    ui.effect(
      "recent-activity",
      Effect.gen(function* () {
        const refresh = Effect.gen(function* () {
          setBusy(true)
          yield* request<Activity>(
            session,
            "analytics",
            { days: query.days, key: query.key || undefined, subjectId: query.subjectId || undefined },
            "POST",
          ).pipe(
            Effect.match({
              onSuccess: (data) => {
                setReport(data)
                setError("")
              },
              onFailure: (error) => setError(error.message),
            }),
          )
          setBusy(false)
        })
        yield* live ? Effect.forever(refresh.pipe(Effect.andThen(Effect.sleep("15 seconds")))) : refresh
      }),
      [session, live, query],
    )
    return (h) => {
      return group(
        Heading(h, {
          title: "Analytics",
          subtitle: "Check incoming product events and explore sampled flag evaluations.",
          children: h.div.class("inline").children(
            Toggle(h, { label: "Live updates", on: live, change: () => toggle(!live) }),
            "Live updates",
            h.button
              .disabled(busy)
              .on(
                "click",
                handle(() => run({ ...query })),
              )
              .children(RefreshCw(h), "Refresh"),
          ),
        }),
        h.div.class("stack").children(
          ProductActivity(h, { session }),
          h.details
            .class("card pad")
            .attr("open", !draft.analytics?.sampleRate || undefined ? "" : undefined)
            .children(
              h.summary(
                "Evaluation history ·",
                " ",
                draft.analytics?.sampleRate
                  ? draft.analytics.sampleRate / 100 + "% of subjects"
                  : "Off in draft",
              ),
              h.div.class("stack").children(
                h.p(
                  "Record flag keys, variants, matched rule names, release and pseudonymous subject IDs. Local SDK reads and simulator runs stay private. Higher sampling increases D1 storage and writes. Retention applies to new records.",
                ),
                h.form
                  .class("triple bottom")
                  .prop("onsubmit", (e: DomEvent<HTMLFormElement, globalThis.SubmitEvent>) => {
                    e.preventDefault()
                    update({
                      ...draft,
                      analytics: { sampleRate: Math.round(Number(rate) * 100), retentionDays: Number(days) },
                    })
                    setSaved(true)
                  })
                  .children(
                    h.label(
                      "Sample (%)",
                      h.input
                        .attr("type", "number")
                        .attr("min", "0")
                        .attr("max", "100")
                        .attr("required", "")
                        .attr("step", "0.01")
                        .disabled(readOnly)
                        .value(rate)
                        .on(
                          "input",
                          handle((e) => {
                            setRate(e.value)
                            setSaved(false)
                          }),
                        ),
                    ),
                    h.label(
                      "Retention (days)",
                      h.input
                        .attr("type", "number")
                        .attr("min", "1")
                        .attr("max", "90")
                        .attr("required", "")
                        .disabled(readOnly)
                        .value(days)
                        .on(
                          "input",
                          handle((e) => {
                            setDays(e.value)
                            setSaved(false)
                          }),
                        ),
                    ),
                    !readOnly && h.button.class("primary").children("Save to draft"),
                  ),
                saved &&
                  h.small
                    .attr("role", "status")
                    .children("History settings saved to draft. Publish the draft to apply them."),
              ),
            ),
          h.form
            .class("card pad stack")
            .prop("onsubmit", (e: DomEvent<HTMLFormElement, globalThis.SubmitEvent>) => {
              e.preventDefault()
              run({ ...filters })
            })
            .children(
              h.div.class("triple").children(
                h.label(
                  "Flag key",
                  h.input
                    .attr("list", "analytics-keys")
                    .attr("placeholder", "All flags")
                    .value(filters.key)
                    .on(
                      "input",
                      handle((e) => setFilters({ ...filters, key: e.value })),
                    ),
                ),
                h.datalist
                  .attr("id", "analytics-keys")
                  .children(draft.flags.map((f) => h.option.attr("value", f.key).key(f.key))),
                admin &&
                  h.label(
                    "Subject ID",
                    h.input
                      .attr("placeholder", "All subjects")
                      .attr("autocomplete", "off")
                      .value(filters.subjectId)
                      .on(
                        "input",
                        handle((e) => setFilters({ ...filters, subjectId: e.value })),
                      ),
                  ),
                h.label(
                  "Time range",
                  h.select
                    .value(String(filters.days))
                    .on(
                      "change",
                      handle((e) => setFilters({ ...filters, days: Number(e.value) })),
                    )
                    .children(
                      [1, 7, 30, 90].map((d) =>
                        h.option
                          .attr("value", String(d))
                          .key(String(d))
                          .children(d === 1 ? "Today" : "Last " + d + " days"),
                      ),
                    ),
                ),
              ),
              h.button.class("start").disabled(busy).children(Search(h), "Apply filters"),
            ),
          error && Alert(h, { children: error }),
          report &&
            group(
              h.div.class("triple").children(
                [
                  ["Recorded calls", report.totals.calls],
                  ["Flag decisions", report.totals.decisions],
                  ["Distinct subjects", report.totals.subjects],
                ].map(([title, n]) =>
                  h.section
                    .class("card pad")
                    .key(String(title))
                    .children(h.small(String(title)), h.h2(count(Number(n)))),
                ),
              ),
              !report.totals.calls
                ? h.div
                    .class("card empty")
                    .children(
                      h.h2("No recorded decisions"),
                      h.p(
                        "Check the filters and publish a positive sample rate. Evaluate a flag with a server or browser SDK, then refresh.",
                      ),
                    )
                : group(
                    h.section
                      .class("card pad stack")
                      .children(
                        Chart(h, { timeline: report.timeline, days: query.days }),
                        h.h3("Reach by variant"),
                        h.small(
                          "Up to 200 combinations by decision count. Served excludes fallbacks. A subject can see multiple variants.",
                        ),
                        h.div
                          .class("table-wrap")
                          .children(
                            h.table(
                              h.thead(
                                h.tr(
                                  h.th("Flag"),
                                  h.th("Variant"),
                                  h.th("Decisions"),
                                  h.th("Served"),
                                  h.th("Subjects"),
                                ),
                              ),
                              h.tbody(
                                report.breakdown.map((d) =>
                                  h.tr
                                    .key(d.flag + ":" + d.variant)
                                    .children(
                                      h.td(h.code(d.flag)),
                                      h.td(d.variant),
                                      h.td(count(d.decisions)),
                                      h.td(count(d.served)),
                                      h.td(count(d.subjects)),
                                    ),
                                ),
                              ),
                            ),
                          ),
                      ),
                    admin &&
                      h.section
                        .class("card pad stack")
                        .children(
                          h.h2("Recent decisions"),
                          h.small("Latest 100 matching decisions. Live updates refresh every 15 seconds."),
                          h.div
                            .class("table-wrap")
                            .children(
                              h.table(
                                h.thead(
                                  h.tr(
                                    h.th("Time"),
                                    h.th("Subject hash"),
                                    h.th("Flag"),
                                    h.th("Variant"),
                                    h.th("Rule or reason"),
                                    h.th("Release"),
                                  ),
                                ),
                                h.tbody(
                                  report.recent.map((d) =>
                                    h.tr
                                      .key(d.id + ":" + d.flag)
                                      .children(
                                        h.td(new Date(d.recorded * 1000).toLocaleString(), h.small(d.source)),
                                        h.td(h.code(d.subject)),
                                        h.td(h.code(d.flag), h.small(d.experiment)),
                                        h.td(d.variant),
                                        h.td(d.rule ?? d.reason),
                                        h.td("v", String(d.version)),
                                      ),
                                  ),
                                ),
                              ),
                            ),
                        ),
                  ),
            ),
        ),
      )
    }
  },
)

type EventActivity = {
  sampled: number
  rows: {
    event: string
    source: string
    events: number
    subjects: number
    attributions: number
    warned: number
    oldestVersion: number
    newestVersion: number
  }[]
}

const ProductActivity = screen(
  "ProductActivity",
  (_: { session: Session }) => {
    const resourceAttempt = 0
    const resourceResult: { data?: EventActivity; error?: string } = {}
    return { resourceAttempt, resourceResult }
  },
  (ui, { session }) => {
    const data = getResource<EventActivity>(ui, session, "activity")
    return (h) => {
      return h.section
        .class("card pad stack")
        .children(
          h.div
            .class("between")
            .children(
              h.h2("Product events"),
              h.button.on("click", handle(data.retry)).children("Refresh events"),
            ),
          data.error
            ? Alert(h, { children: data.error })
            : !data.data
              ? h.p("Loading product events…")
              : data.data.sampled === 0
                ? h.p(
                    "No events arrived through the product SDK in the last 72 hours. Use Event catalog to connect events to an experiment.",
                  )
                : group(
                    h.p(
                      "Top 50 event and producer pairs across the last ",
                      count(data.data.sampled),
                      " captures, limited to 5,000 in 72 hours. Direct analytics batches go straight to the lake.",
                    ),
                    h.div
                      .class("table-wrap")
                      .children(
                        h.table(
                          h.thead(
                            h.tr(
                              h.th("Event"),
                              h.th("Release"),
                              h.th("Captures"),
                              h.th("Subjects"),
                              h.th("Attributions"),
                              h.th("Warnings"),
                            ),
                          ),
                          h.tbody(
                            data.data.rows.map((r) =>
                              h.tr
                                .key(r.source + r.event)
                                .children(
                                  h.td(r.event, h.small(r.source)),
                                  h.td(
                                    "v",
                                    String(r.oldestVersion),
                                    r.newestVersion !== r.oldestVersion ? "–" + r.newestVersion : "",
                                  ),
                                  h.td(count(r.events)),
                                  h.td(count(r.subjects)),
                                  h.td(count(r.attributions)),
                                  h.td(count(r.warned)),
                                ),
                            ),
                          ),
                        ),
                      ),
                    h.small(
                      "Attributions count accepted enrollments and outcomes. Warnings count captures with validation issues. A subject is a distinct ID at capture.",
                    ),
                  ),
        )
    }
  },
)
