import { Command, Component, Query, UiSchema, UiStruct } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { ConfigSchema, ConsoleApi, RequestError, Session } from "./api"
import { failureMessage } from "./effects"
import { css, group, type UI } from "./view"
import { RefreshCw, Search } from "./icons"
import { Alert, Heading, Toggle, count } from "./ui"
import "./analytics.css"

const Decisions = { subjects: Schema.Int, decisions: Schema.Int }
const Activity = Schema.Struct({
  totals: Schema.Struct({ calls: Schema.Int, ...Decisions }),
  breakdown: Schema.Array(
    Schema.Struct({ flag: Schema.String, variant: Schema.String, served: Schema.Int, ...Decisions }),
  ),
  timeline: Schema.Array(Schema.Struct({ day: Schema.String, ...Decisions })),
  recent: Schema.Array(
    Schema.Struct({
      id: Schema.Int,
      recorded: Schema.Number,
      version: Schema.Int,
      source: Schema.String,
      subject: Schema.String,
      flag: Schema.String,
      variant: Schema.String,
      rule: Schema.NullOr(Schema.String),
      reason: Schema.String,
      experiment: Schema.NullOr(Schema.String),
    }),
  ),
})
const EventActivity = Schema.Struct({
  sampled: Schema.Int,
  rows: Schema.Array(
    Schema.Struct({
      event: Schema.String,
      source: Schema.String,
      events: Schema.Int,
      subjects: Schema.Int,
      attributions: Schema.Int,
      warned: Schema.Int,
      oldestVersion: Schema.Int,
      newestVersion: Schema.Int,
    }),
  ),
})
const Filters = Schema.Struct({ key: Schema.String, subjectId: Schema.String, days: Schema.Int })
const activityArgs = { session: Session, filters: Filters, live: Schema.Boolean }
class GetActivity extends Query.Service<GetActivity>()("analytics/GetActivity", {
  args: activityArgs,
  success: Activity,
  error: RequestError,
  staleTime: 0,
  idleTimeToLive: 0,
  persist: false,
  refetchInterval: (_, { live }) => (live ? "15 seconds" : undefined),
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { request } = yield* ConsoleApi
      return ({ session, filters: { days, key, subjectId } }) =>
        request<typeof Activity.Type>(
          session,
          "analytics",
          { days, key: key || undefined, subjectId: subjectId || undefined },
          "POST",
        )
    }),
  )
}
class GetEvents extends Query.Service<GetEvents>()("analytics/GetEvents", {
  args: { session: Session },
  success: EventActivity,
  error: RequestError,
  staleTime: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { request } = yield* ConsoleApi
      return ({ session }) => request<typeof EventActivity.Type>(session, "activity")
    }),
  )
}
const RefreshEvents = Command.make("analytics/RefreshEvents", { args: { session: Session } }, (args) =>
  GetEvents.invalidate(args).pipe(Effect.as(Component.noop)),
)
const RefreshActivity = Command.make("analytics/RefreshActivity", { args: activityArgs }, (args) =>
  GetActivity.invalidate(args).pipe(Effect.as(Component.noop)),
)

function Chart<M>(
  h: UI<M>,
  {
    timeline,
    days,
    timestamp,
  }: { timeline: (typeof Activity.Type)["timeline"]; days: number; timestamp: number },
) {
  const max = Math.max(1, ...timeline.map((d) => d.decisions))
  const end = new Date(timestamp).toISOString().slice(0, 10)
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

const AnalyticsMessage = UiSchema.TaggedEnum({
  ClickedRefresh: {},
  ClickedRefreshEvents: {},
  ToggledLive: {},
  UpdatedSampleRate: { value: Schema.String },
  UpdatedRetention: { value: Schema.String },
  SubmittedSampling: {},
  UpdatedFlagKey: { value: Schema.String },
  UpdatedSubject: { value: Schema.String },
  ChangedRange: { days: Schema.Int },
  SubmittedFilters: {},
})
const AnalyticsEvents = UiSchema.TaggedEnum({ RequestedConfig: { config: ConfigSchema } })
const Sampling = Schema.Struct({ sampleRate: Schema.Number, retentionDays: Schema.Int })
const AnalyticsDef = Html.component({
  name: "Analytics",
  props: Schema.Struct({
    session: Session,
    admin: Schema.Boolean,
    draft: ConfigSchema,
    readOnly: Schema.Boolean,
  }),
  model: Schema.Struct({
    live: Schema.Boolean,
    filters: Filters,
    query: Filters,
    rate: Schema.NullOr(Schema.String),
    days: Schema.NullOr(Schema.String),
    saved: Schema.NullOr(Sampling),
  }),
  message: AnalyticsMessage,
  events: AnalyticsEvents,
  restore: false,
  queries: {
    activity: {
      query: GetActivity,
      args: ({ props, model }) => ({ session: props.session, filters: model.query, live: model.live }),
      dropPrevious: true,
      restore: false,
    },
    events: { query: GetEvents, args: ({ props }) => ({ session: props.session }) },
  },
})

const productActivity = AnalyticsDef.fragment((h) => {
  const events = h.queries.events
  const data = AsyncResult.isSuccess(events) ? events.value : undefined
  return h.section
    .class("card pad stack")
    .children(
      h.div
        .class("between")
        .children(
          h.h2("Product events"),
          h.button.on("click", AnalyticsMessage.ClickedRefreshEvents()).children("Refresh events"),
        ),
      AsyncResult.isFailure(events)
        ? Alert(h, { children: failureMessage(events.cause) })
        : !data
          ? h.p("Loading product events…")
          : data.sampled === 0
            ? h.p(
                "No events arrived through the product SDK in the last 72 hours. Use Event catalog to connect events to an experiment.",
              )
            : group(
                h.p(
                  "Top 50 event and producer pairs across the last ",
                  count(data.sampled),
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
                        data.rows.map((r) =>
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
})

const initialFilters = { key: "", subjectId: "", days: 7 }
export const Analytics = AnalyticsDef.make({
  init: () => ({
    live: false,
    filters: initialFilters,
    query: initialFilters,
    rate: null,
    days: null,
    saved: null,
  }),
  update: {
    ClickedRefresh: ($) =>
      $.run(RefreshActivity.make({ session: $.props.session, filters: $.model.query, live: $.model.live })),
    ClickedRefreshEvents: ($) => $.run(RefreshEvents.make({ session: $.props.session })),
    ToggledLive: ($) => $.evolve({ live: !$.model.live }),
    UpdatedSampleRate: ($, { value }) => $.evolve({ rate: value, saved: null }),
    UpdatedRetention: ($, { value }) => $.evolve({ days: value, saved: null }),
    SubmittedSampling: ($) => {
      if ($.props.readOnly) return $.model
      const { draft } = $.props
      const { rate, days } = $.model
      const analytics = {
        sampleRate: rate === null ? (draft.analytics?.sampleRate ?? 0) : Math.round(Number(rate) * 100),
        retentionDays: days === null ? (draft.analytics?.retentionDays ?? 7) : Number(days),
      }
      return $.evolve({ rate: null, days: null, saved: analytics }).emit(
        AnalyticsEvents.RequestedConfig({ config: { ...draft, analytics } }),
      )
    },
    UpdatedFlagKey: ($, { value }) => $.evolve({ filters: UiStruct.evolve({ key: value }) }),
    UpdatedSubject: ($, { value }) => $.evolve({ filters: UiStruct.evolve({ subjectId: value }) }),
    ChangedRange: ($, { days }) => $.evolve({ filters: UiStruct.evolve({ days }) }),
    SubmittedFilters: ($) => {
      const { filters, query, live } = $.model
      return filters.key === query.key && filters.subjectId === query.subjectId && filters.days === query.days
        ? $.run(RefreshActivity.make({ session: $.props.session, filters, live }))
        : $.evolve({ query: filters })
    },
  },
  view: (h, model) => {
    const { draft, admin, readOnly } = h.props
    const { filters, query, live } = model
    const activity = h.queries.activity
    const busy = activity.waiting
    const report = AsyncResult.isSuccess(activity) ? activity.value : undefined
    const error = AsyncResult.isFailure(activity) ? failureMessage(activity.cause) : ""
    const rate = model.rate ?? String((draft.analytics?.sampleRate ?? 0) / 100)
    const days = model.days ?? String(draft.analytics?.retentionDays ?? 7)
    const saved =
      model.saved &&
      model.saved.sampleRate === draft.analytics?.sampleRate &&
      model.saved.retentionDays === draft.analytics?.retentionDays
    return h.div.class("view-fragment").children(
      Heading(h, {
        title: "Analytics",
        subtitle: "Check incoming product events and explore sampled flag evaluations.",
        children: h.div
          .class("inline")
          .children(
            Toggle(h, { label: "Live updates", on: live, change: AnalyticsMessage.ToggledLive() }),
            "Live updates",
            h.button
              .disabled(busy)
              .on("click", AnalyticsMessage.ClickedRefresh())
              .children(RefreshCw(h), "Refresh"),
          ),
      }),
      h.div.class("stack").children(
        productActivity(h),
        h.details
          .class("card pad")
          .attr("open", !draft.analytics?.sampleRate ? "" : undefined)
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
                .on("submit", AnalyticsMessage.SubmittedSampling())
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
                      .on("input", ({ value }) => AnalyticsMessage.UpdatedSampleRate({ value })),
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
                      .on("input", ({ value }) => AnalyticsMessage.UpdatedRetention({ value })),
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
          .on("submit", AnalyticsMessage.SubmittedFilters())
          .children(
            h.div.class("triple").children(
              h.label(
                "Flag key",
                h.input
                  .attr("list", "analytics-keys")
                  .attr("placeholder", "All flags")
                  .value(filters.key)
                  .on("input", ({ value }) => AnalyticsMessage.UpdatedFlagKey({ value })),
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
                    .on("input", ({ value }) => AnalyticsMessage.UpdatedSubject({ value })),
                ),
              h.label(
                "Time range",
                h.select
                  .value(String(filters.days))
                  .on("change", ({ value }) => AnalyticsMessage.ChangedRange({ days: Number(value) }))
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
          AsyncResult.isSuccess(activity) &&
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
                  h.section.class("card pad stack").children(
                    Chart(h, {
                      timeline: report.timeline,
                      days: query.days,
                      timestamp: activity.timestamp,
                    }),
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
  },
}).pipe(Component.provide([GetActivity.layer, GetEvents.layer]))
