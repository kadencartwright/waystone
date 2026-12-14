import { group, SelectDefault } from "./view"
import { UiSchema, Command, Component } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { ConsoleApi, ConfigSchema, Session } from "./api"
import { validateInput, failureMessage } from "./effects"
import { metricBinding, metricQueries, type MetricSpec, type PublishedMetric } from "@waystone/core/metrics"
import type { Config } from "@waystone/core/types"
import { validateConfig } from "@waystone/core/validation"
import { Alert } from "./ui"
import { SqlEditor } from "./sql-editor"
import { Identifier, StudioProps } from "./studio-ui"

const defaultSql = "SELECT user_id FROM events"

const EventSource = Schema.Literals(["server", "browser", "either"])
const Properties = Schema.Record(
  Schema.String,
  Schema.Union([Schema.String, Schema.Number, Schema.Boolean, Schema.Null]),
)
const parseProperties = Schema.decodeUnknownSync(Schema.fromJsonString(Properties))
const Published = {
  key: Schema.String,
  title: Schema.String,
  revision: Schema.Number,
  createdAt: Schema.Number,
  models: Schema.Record(Schema.String, Schema.Number),
}
const MetricSchema = Schema.Union([
  Schema.Struct({
    ...Published,
    kind: Schema.Literal("people"),
    windowHours: Schema.Number,
    rule: Schema.Struct({ event: Schema.String, source: EventSource, where: Schema.optionalKey(Properties) }),
  }),
  Schema.Struct({
    ...Published,
    kind: Schema.Literal("sql"),
    sql: Schema.String,
    report: Schema.optionalKey(Schema.String),
    engine: Schema.optionalKey(Schema.Literal("iceberg")),
  }),
])
const MetricKind = Schema.Literals(["people", "sql"])
const Report = { name: Schema.String, version: Schema.Number }
const Fields = Schema.Record(Schema.String, Schema.String)
const Definition = { key: Schema.String, kind: MetricKind, source: Schema.String, sql: Schema.String }
const MetricsMessage = UiSchema.TaggedEnum({
  ClickedNewMetric: {},
  ClickedRevise: { metric: MetricSchema },
  UpdatedKey: { key: Schema.String },
  SelectedKind: { kind: MetricKind },
  SelectedSource: { source: Schema.String },
  UpdatedSql: { sql: Schema.String },
  SelectedTarget: { target: Schema.String },
  SubmittedMetric: { fields: Fields },
  ClickedReport: Report,
  ClickedPin: { metric: MetricSchema },
  SucceededPublishMetric: { metric: MetricSchema },
  FailedPublishMetric: { error: Schema.String },
  SucceededPinMetric: { config: ConfigSchema, notice: Schema.String },
  FailedPinMetric: { error: Schema.String },
})
const MetricsEvents = UiSchema.TaggedEnum({
  RequestedInspect: Report,
  Published: { notice: Schema.String },
  RequestedConfig: { config: ConfigSchema, notice: Schema.String },
})
function sourceFor(m?: PublishedMetric) {
  return {
    sql: m?.kind === "sql" ? m.sql : defaultSql,
    source: m?.kind !== "sql" ? "iceberg" : m.report ? "report/" + m.report : (m.engine ?? "local"),
  }
}
function definitionFor(selected?: PublishedMetric) {
  return {
    selected,
    key: selected?.key ?? "",
    kind: selected?.kind ?? "people",
    ...sourceFor(selected),
    error: "",
  }
}
function pinMetric(draft: Config, target: string, m: PublishedMetric) {
  const next = structuredClone(draft)
  const study = next.flags.find((f) => f.key === target)?.experiment
  if (!study?.measurement) throw Error("Choose a mapped binary experiment in the flag draft.")
  const binding = metricBinding(m)
  if (binding.windowHours !== study.windowHours) throw Error("The experiment window must match this metric.")
  next.events ??= {}
  const previous = next.events[binding.ref]
  if (previous && JSON.stringify(previous) !== JSON.stringify(binding.rule))
    throw Error("The draft already contains a different rule with this key.")
  next.events[binding.ref] = binding.rule
  study.measurement.outcomes[study.primary.key] = binding.ref
  study.primary.definition = binding.definition
  return validateConfig(next)
}
const PinMetric = Command.make(
  "metrics/PinMetric",
  { args: { draft: ConfigSchema, target: Schema.String, metric: MetricSchema } },
  ({ draft, target, metric }) =>
    validateInput(() => pinMetric(draft, target, metric)).pipe(
      Effect.matchCause({
        onSuccess: (config) =>
          MetricsMessage.SucceededPinMetric({
            config,
            notice:
              "Pinned " +
              metric.key +
              " v" +
              metric.revision +
              " to the draft. Use a new study ID for an existing experiment.",
          }),
        onFailure: (c) => MetricsMessage.FailedPinMetric({ error: failureMessage(c) }),
      }),
    ),
)
class PublishMetric extends Command.Service<PublishMetric>()("metrics/PublishMetric", {
  args: { ...Definition, session: Session, expected: Schema.Number, fields: Fields },
  success: MetricsMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { run } = yield* ConsoleApi
      return ({ session, expected, kind, key, source, fields }) =>
        Effect.gen(function* () {
          const registered = source.startsWith("report/")
          const title = fields.title
          const engine = registered
            ? { report: source.slice(7) }
            : source === "iceberg"
              ? { engine: "iceberg" as const }
              : {}
          const metric: MetricSpec =
            kind === "sql"
              ? { kind, key, title, sql: String(fields.sql), ...engine }
              : {
                  kind,
                  key,
                  title,
                  windowHours: Number(fields.hours),
                  rule: {
                    event: String(fields.event),
                    source: yield* validateInput(() => Schema.decodeUnknownSync(EventSource)(fields.source)),
                    where: yield* validateInput(() => parseProperties(fields.filters || "{}")),
                  },
                }
          const published = yield* run(MetricSchema)(session, {
            op: "defineMetric",
            expected,
            metric,
          })

          return MetricsMessage.SucceededPublishMetric({ metric: published })
        }).pipe(
          Effect.catchCause((c) =>
            Effect.succeed(MetricsMessage.FailedPublishMetric({ error: failureMessage(c) })),
          ),
        )
    }),
  )
}
export const Metrics = Html.component({
  name: "Metrics",
  props: Schema.Struct({ ...StudioProps, draft: ConfigSchema }),
  events: MetricsEvents,
  message: MetricsMessage,
  model: Schema.Struct({
    ...Definition,
    selected: Schema.UndefinedOr(MetricSchema),
    target: Schema.String,
    error: Schema.String,
  }),
})
  .make({
    init: () => ({ ...definitionFor(), target: "" }),
    update: {
      ClickedNewMetric: ($) => $.evolve(definitionFor()),
      ClickedRevise: ($, { metric }) => $.evolve(definitionFor(metric)),
      UpdatedKey: ($, { key }) => $.evolve({ key }),
      SelectedKind: ($, { kind }) => $.evolve({ kind, ...sourceFor($.model.selected) }),
      SelectedSource: ($, { source }) =>
        $.evolve({
          source,
          sql: source.startsWith("report/")
            ? ($.props.catalog.lakeReports?.find((q) => q.name === source.slice(7))?.sql ?? "")
            : $.model.source.startsWith("report/")
              ? defaultSql
              : $.model.sql,
        }),
      UpdatedSql: ($, { sql }) => $.evolve({ sql }),
      SelectedTarget: ($, { target }) => $.evolve({ target }),
      SubmittedMetric: ($, { fields }) => {
        const { key, kind, source, sql, selected } = $.model
        return $.evolve({ error: "" }).run(
          PublishMetric.make({
            fields,
            session: $.props.session,
            expected: selected?.revision ?? 0,
            key,
            kind,
            source,
            sql,
          }),
        )
      },
      ClickedPin: ($, { metric }) =>
        $.evolve({ error: "" }).run(PinMetric.make({ metric, target: $.model.target, draft: $.props.draft })),
      ClickedReport: ($, { name, version }) => $.emit(MetricsEvents.RequestedInspect({ name, version })),
      SucceededPublishMetric: ($, { metric }) =>
        $.evolve(definitionFor(metric)).emit(
          MetricsEvents.Published({
            notice: "Published " + metric.key + " v" + metric.revision + ". Earlier revisions remain pinned.",
          }),
        ),
      FailedPublishMetric: ($, { error }) => $.evolve({ error }),
      SucceededPinMetric: ($, { config, notice }) =>
        $.emit(MetricsEvents.RequestedConfig({ config, notice })),
      FailedPinMetric: ($, { error }) => $.evolve({ error }),
    },
    view: (h, { key, kind, target, selected, sql, source, error }) => {
      const { catalog, draft } = h.props
      const busy = h.isRunning(PublishMetric) || h.isRunning(PinMetric)
      const latest = catalog.metrics.find((m) => m.key === key)
      const registered = source.startsWith("report/")
      const disconnected = kind === "sql" && source !== "local" && !catalog.iceberg?.length
      const eligible = draft.flags.filter(
        (f) =>
          f.experiment?.measurement &&
          (!f.experiment.primary.aggregation || f.experiment.primary.aggregation === "binary"),
      )
      return h.div.class("studio-workbench").children(
        h.form
          .class("card pad stack")
          .on("submit", ({ fields }) => MetricsMessage.SubmittedMetric({ fields }))
          .key(selected ? selected.key + selected.revision : "new")
          .children(
            h.div
              .class("between")
              .children(
                h.h2(selected ? "Revise metric" : "New metric"),
                selected &&
                  h.button
                    .attr("type", "button")
                    .on("click", MetricsMessage.ClickedNewMetric())
                    .children("New metric"),
              ),
            h.label(
              "Metric title",
              h.input
                .attr("required", "")
                .attr("name", "title")
                .attr("maxlength", "88")
                .prop("defaultValue", selected?.title)
                .attr("placeholder", "Weekly active listeners"),
            ),
            Identifier(h, {
              label: "Metric key",
              value: key,
              change: (key) => MetricsMessage.UpdatedKey({ key }),
              locked: !!selected,
            }),
            h.label(
              "Definition",
              h.select
                .value(kind)
                .on("change", ({ value }) =>
                  MetricsMessage.SelectedKind({ kind: value === "sql" ? "sql" : "people" }),
                )
                .children(
                  h.option.attr("value", "people").children("Unique people who performed an event"),
                  h.option.attr("value", "sql").children("People from a SQL query"),
                ),
            ),
            kind === "people"
              ? [
                  h.label(
                    "Event name",
                    h.input
                      .attr("required", "")
                      .attr("name", "event")
                      .prop("defaultValue", selected?.kind === "people" ? selected.rule.event : ""),
                  ),
                  h.div.class("studio-fields").children(
                    h.label(
                      "Lookback in hours",
                      h.input
                        .attr("required", "")
                        .attr("type", "number")
                        .attr("min", "1")
                        .attr("max", "2160")
                        .attr("name", "hours")
                        .prop(
                          "defaultValue",
                          String(selected?.kind === "people" ? selected.windowHours : 168),
                        ),
                    ),
                    h.label(
                      "Event source",
                      h.select
                        .attr("name", "source")
                        .onMount(
                          SelectDefault({
                            value: selected?.kind === "people" ? selected.rule.source : "either",
                          }),
                        )
                        .children(
                          h.option.attr("value", "either").children("Server and browser"),
                          h.option.attr("value", "server").children("Server"),
                          h.option.attr("value", "browser").children("Browser"),
                        ),
                    ),
                  ),
                  h.label(
                    "Property filters (JSON)",
                    h.textarea
                      .attr("name", "filters")
                      .attr("rows", "3")
                      .prop(
                        "defaultValue",
                        JSON.stringify(
                          selected?.kind === "people" ? (selected.rule.where ?? {}) : {},
                          null,
                          2,
                        ),
                      ),
                  ),
                  h.small(
                    "Reports look back from now. Experiments measure the same event for this many hours after entry.",
                  ),
                ]
              : group(
                  h.label(
                    "Query engine",
                    h.select
                      .value(source)
                      .on("change", ({ value }) => MetricsMessage.SelectedSource({ source: value }))
                      .children(
                        h.option.attr("value", "iceberg").children("Iceberg · Basin SQL"),
                        h.option.attr("value", "local").children("Local SQLite · local tables only"),
                        catalog.lakeReports
                          ?.filter((q) => !Object.keys(q.params).length)
                          .map((q) =>
                            h.option
                              .attr("value", "report/" + q.name)
                              .key(q.name)
                              .children("Approved report · ", q.name),
                          ),
                      ),
                  ),
                  disconnected &&
                    Alert(h, {
                      children: "Connect Iceberg for this environment in WAYSTONE_LAKE to publish.",
                    }),
                  SqlEditor(h, {
                    label: "Membership SQL",
                    readOnly: registered,
                    rows: 7,
                    required: true,
                    value: sql,
                    change: (sql) => MetricsMessage.UpdatedSql({ sql }),
                  }),
                  h.small(
                    "Return a user_id column. Use the result for reports or eligibility. Only event metrics can measure a live outcome.",
                  ),
                ),
            error && Alert(h, { children: error }),
            h.button
              .disabled(busy || disconnected || latest?.revision !== selected?.revision)
              .class("primary")
              .children("Publish metric v", String((selected?.revision ?? 0) + 1)),
          ),
        h.section.class("card pad stack").children(
          h.h2("Metric library"),
          !catalog.metrics.length &&
            h.p("Publish once to create a count report and a list of people for your audiences."),
          !!eligible.length &&
            h.label(
              "Draft experiment",
              h.select
                .value(target)
                .on("change", (e) => MetricsMessage.SelectedTarget({ target: e.value }))
                .children(
                  h.option.attr("value", "").children("Choose a flag"),
                  eligible.map((f) =>
                    h.option
                      .attr("value", f.key)
                      .key(f.key)
                      .children(f.key, " · ", String(f.experiment!.windowHours), "h"),
                  ),
                ),
            ),
          catalog.metrics.map((m) =>
            h.section
              .class("stack")
              .key(m.key + "@" + m.revision)
              .children(
                h.div
                  .class("between")
                  .children(
                    h.strong(m.title),
                    h.span.class("badge mono").children(m.key, " v", String(m.revision)),
                  ),
                h.small(
                  m.kind === "sql"
                    ? (m.report || m.engine ? "Iceberg" : "Local SQLite") + " · SQL membership"
                    : m.rule.event + " · " + m.windowHours + "h",
                  Object.entries(m.models).map(([n, v]) => " · " + n + " v" + v),
                ),
                h.div.class("inline studio-wrap").children(
                  h.button.on("click", MetricsMessage.ClickedRevise({ metric: m })).children("Definition"),
                  h.button
                    .on("click", MetricsMessage.ClickedReport(metricQueries(m).count))
                    .children("Count"),
                  h.button
                    .on("click", MetricsMessage.ClickedReport(metricQueries(m).members))
                    .children("Members"),
                  m.kind === "people" &&
                    target &&
                    h.button
                      .disabled(busy)
                      .on("click", MetricsMessage.ClickedPin({ metric: m }))
                      .children("Pin as primary"),
                ),
              ),
          ),
        ),
      )
    },
  })
  .pipe(Component.provide(PublishMetric.layer))
