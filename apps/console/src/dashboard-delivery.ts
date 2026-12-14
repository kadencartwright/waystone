import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { group, type UI } from "./view"
import { failureMessage } from "./effects"
import { Bell } from "./icons"
import {
  comparisons,
  evaluateAlert,
  frequencies,
  reductions,
  subscribable,
  type AlertRule,
} from "@waystone/core/dashboardDelivery"
import type { Result } from "@waystone/core/studio"
import { ConsoleApi, RequestError, Session } from "./api"
import { BoardSchema, ResultSchema, type Board } from "./studio-ui"
import { Alert, Modal } from "./ui"
import "./dashboard-delivery.css"

const DeliveryProps = Schema.Struct({ session: Session, board: BoardSchema })
const Comparison = Schema.Literals(["above", "below", "up", "down", "anomaly"])
const Reduction = Schema.Literals(["last", "sum", "mean", "min", "max"])
const Frequency = Schema.Literals(["quarterHour", "hour", "day", "week", "month"])
const View = Schema.Literals(["Summary", "Alert", "Manage"])
const AlertSchema = Schema.Struct({
  column: Schema.String,
  comparison: Comparison,
  reduction: Reduction,
  threshold: Schema.Number,
})
const Schedule = {
  dashboard: Schema.String,
  version: Schema.Number,
  frequency: Frequency,
  destination: Schema.String,
  tiles: Schema.Array(Schema.Number),
  alert: Schema.optional(AlertSchema),
}
const Schedules = Schema.Struct({
  destinations: Schema.Array(
    Schema.Struct({ name: Schema.String, kind: Schema.Literals(["email", "webhook", "slack"]) }),
  ),
  subscriptions: Schema.Array(
    Schema.Struct({
      ...Schedule,
      start: Schema.Number,
      id: Schema.String,
      paused: Schema.Boolean,
      checked: Schema.NullOr(Schema.Number),
      sent: Schema.NullOr(Schema.Number),
      next: Schema.NullOr(Schema.Number),
      status: Schema.String,
      lastValue: Schema.optional(Schema.Number),
    }),
  ),
})
const Change = Schema.Union([
  Schema.Struct({ action: Schema.Literal("create"), ...Schedule, start: Schema.optional(Schema.Number) }),
  Schema.Struct({ action: Schema.Literals(["remove", "pause", "resume"]), id: Schema.String }),
])

class ListSubscriptions extends Query.Service<ListSubscriptions>()("dashboards/ListSubscriptions", {
  args: { session: Session, attempt: Schema.Number },
  success: Schedules,
  error: RequestError,
  idleTimeToLive: 0,
  staleTime: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { read } = yield* ConsoleApi
      return ({ session }) => read(Schedules)(session, "subscriptions")
    }),
  )
}
class PreviewAlert extends Query.Service<PreviewAlert>()("dashboards/PreviewAlert", {
  args: {
    session: Session,
    dashboard: Schema.String,
    version: Schema.Number,
    index: Schema.Number,
    attempt: Schema.Number,
  },
  success: ResultSchema,
  error: RequestError,
  idleTimeToLive: 0,
  staleTime: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { run } = yield* ConsoleApi
      return ({ session, dashboard, version, index }) =>
        run(ResultSchema)(session, { op: "tile", dashboard, version, index, refresh: true })
    }),
  )
}
const DeliveryDialogMessage = UiSchema.TaggedEnum({
  ClickedClose: {},
  ClickedRetry: {},
  SelectedView: { view: View },
  ClickedRemove: { id: Schema.String },
  ClickedCancelRemoval: {},
  ConfirmedRemoval: { id: Schema.String },
  ClickedPause: { id: Schema.String },
  ClickedResume: { id: Schema.String },
  SelectedReport: { index: Schema.Number },
  UpdatedColumn: { column: Schema.String },
  SelectedReduction: { reduction: Reduction },
  SelectedComparison: { comparison: Comparison },
  UpdatedThreshold: { threshold: Schema.String },
  ClickedCheck: {},
  ToggledReport: { index: Schema.Number, checked: Schema.Boolean },
  SelectedDestination: { destination: Schema.String },
  SelectedFrequency: { frequency: Frequency },
  UpdatedStart: { start: Schema.String },
  SubmittedSchedule: {},
  SucceededChangeSubscription: { notice: Schema.String },
  FailedChangeSubscription: { error: Schema.String },
})
const DeliveryDialogEvents = UiSchema.TaggedEnum({ RequestedClose: {} })
class ChangeSubscription extends Command.Service<ChangeSubscription>()("dashboards/ChangeSubscription", {
  args: { session: Session, change: Change },
  success: DeliveryDialogMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { request } = yield* ConsoleApi
      return ({ session, change }) =>
        request(session, "subscriptions", change, "POST").pipe(
          Effect.matchCause({
            onSuccess: () =>
              DeliveryDialogMessage.SucceededChangeSubscription({
                notice:
                  change.action === "create"
                    ? change.alert
                      ? "Alert scheduled."
                      : "Summary scheduled."
                    : { remove: "Schedule removed.", pause: "Schedule paused.", resume: "Schedule resumed." }[
                        change.action
                      ],
              }),
            onFailure: (cause) =>
              DeliveryDialogMessage.FailedChangeSubscription({ error: failureMessage(cause) }),
          }),
        )
    }),
  )
}
const availableReports = (board: Board) =>
  board.tiles.map((tile, index) => ({ tile, index })).filter(({ tile }) => subscribable(tile))
const DeliveryDialogDef = Html.component({
  name: "DeliveryDialog",
  props: DeliveryProps,
  model: Schema.Struct({
    view: View,
    tiles: Schema.Array(Schema.Number),
    index: Schema.Number,
    column: Schema.String,
    comparison: Comparison,
    reduction: Reduction,
    threshold: Schema.String,
    destination: Schema.String,
    frequency: Frequency,
    start: Schema.String,
    confirmation: Schema.String,
    notice: Schema.String,
    attempt: Schema.Number,
    sampleAttempt: Schema.Number,
    busy: Schema.Boolean,
    error: Schema.String,
  }),
  message: DeliveryDialogMessage,
  events: DeliveryDialogEvents,
  queries: {
    schedules: {
      query: ListSubscriptions,
      args: ({ props, model }) => ({ session: props.session, attempt: model.attempt }),
      dropPrevious: true,
    },
    sample: {
      query: PreviewAlert,
      args: ({ props: { session, board }, model }) =>
        model.sampleAttempt > 0
          ? {
              session,
              dashboard: board.name,
              version: board.version,
              index: model.index,
              attempt: model.sampleAttempt,
            }
          : undefined,
      dropPrevious: true,
    },
  },
})
const DeliveryDialog = DeliveryDialogDef.make({
  init: ({ props }) => {
    const tiles = availableReports(props.board).map(({ index }) => index)
    return {
      view: "Summary",
      tiles,
      index: tiles[0] ?? 0,
      column: "value",
      comparison: "above",
      reduction: "last",
      threshold: "0",
      destination: "",
      frequency: "day",
      start: "",
      confirmation: "",
      notice: "",
      attempt: 0,
      sampleAttempt: 0,
      busy: false,
      error: "",
    }
  },
  update: ($, message) => {
    const { session, board } = $.props
    const { view, tiles, index, column, comparison, reduction, threshold, destination, frequency, start } =
      $.model
    const change = (change: typeof Change.Type) =>
      $.model.busy
        ? $.model
        : $.evolve({ error: "", notice: "", busy: true }).run(ChangeSubscription.make({ session, change }))
    return DeliveryDialogMessage.match(message, {
      ClickedClose: () => ($.model.busy ? $.model : $.emit(DeliveryDialogEvents.RequestedClose())),
      ClickedRetry: () => $.evolve({ attempt: (v) => v + 1 }),
      SelectedView: ({ view }) => $.evolve({ view, notice: "", confirmation: "", error: "" }),
      ClickedRemove: ({ id }) => $.evolve({ confirmation: id }),
      ClickedCancelRemoval: () => $.evolve({ confirmation: "" }),
      ConfirmedRemoval: ({ id }) => change({ action: "remove", id }),
      ClickedPause: ({ id }) => change({ action: "pause", id }),
      ClickedResume: ({ id }) => change({ action: "resume", id }),
      SelectedReport: ({ index }) => $.evolve({ index, sampleAttempt: 0 }),
      UpdatedColumn: ({ column }) => $.evolve({ column }),
      SelectedReduction: ({ reduction }) => $.evolve({ reduction }),
      SelectedComparison: ({ comparison }) =>
        $.evolve({
          comparison,
          threshold:
            comparison === "anomaly" ? "3" : comparison === "above" || comparison === "below" ? "0" : "10",
        }),
      UpdatedThreshold: ({ threshold }) => $.evolve({ threshold }),
      ClickedCheck: () => $.evolve({ sampleAttempt: (v) => v + 1 }),
      ToggledReport: ({ index, checked }) =>
        $.evolve({ tiles: checked ? [...tiles, index] : tiles.filter((i) => i !== index) }),
      SelectedDestination: ({ destination }) => $.evolve({ destination }),
      SelectedFrequency: ({ frequency }) => $.evolve({ frequency }),
      UpdatedStart: ({ start }) => $.evolve({ start }),
      SubmittedSchedule: () =>
        change({
          action: "create",
          dashboard: board.name,
          version: board.version,
          frequency,
          destination,
          start: start ? Date.parse(start + "Z") / 1000 : undefined,
          tiles: view === "Alert" ? [index] : tiles,
          alert:
            view === "Alert" ? { column, comparison, reduction, threshold: Number(threshold) } : undefined,
        }),
      SucceededChangeSubscription: ({ notice }) =>
        $.evolve({ busy: false, confirmation: "", view: "Manage", notice, attempt: (v) => v + 1 }),
      FailedChangeSubscription: ({ error }) => $.evolve({ busy: false, error }),
    })
  },
  view: (h, model) => {
    const { session, board } = h.props
    const { schedules, sample: preview } = h.queries
    const available = availableReports(board)
    const data = schedules._tag === "Success" ? schedules.value : undefined
    const loadingError = schedules._tag === "Failure" ? failureMessage(schedules.cause) : undefined
    const sample = preview._tag === "Success" ? preview.value : undefined
    const {
      view,
      tiles,
      index,
      column,
      comparison,
      reduction,
      threshold,
      destination,
      frequency,
      start,
      confirmation,
      notice,
      busy,
      error,
    } = model
    const list = data?.subscriptions.filter((s) => s.dashboard === board.name)
    const alert = view === "Alert"
    const rule = { column, comparison, reduction, threshold: Number(threshold) }
    const tileName = (index: number) => board.tiles[index]?.title || board.tiles[index]?.name
    return Modal(h, {
      wide: true,
      title: "Subscriptions and alerts",
      label: board.title + " · v" + board.version,
      close: DeliveryDialogMessage.ClickedClose(),
      children: h.div.class("delivery stack modal-body").children(
        h.div.class("studio-segment").children(
          (["Summary", "Alert", "Manage"] as const).map((key) =>
            h.button
              .attr("type", "button")
              .disabled(busy)
              .attr("aria-pressed", view === key ? "true" : "false")
              .on("click", DeliveryDialogMessage.SelectedView({ view: key }))
              .key(key)
              .children(key, key === "Manage" && list ? " (" + list.length + ")" : ""),
          ),
        ),
        error && Alert(h, { children: error }),
        notice && Alert(h, { success: true, children: notice }),
        loadingError
          ? Alert(h, {
              children: [
                loadingError,
                " ",
                h.button
                  .attr("type", "button")
                  .on("click", DeliveryDialogMessage.ClickedRetry())
                  .children("Retry"),
              ],
            })
          : !data
            ? h.p("Loading subscriptions…")
            : view === "Manage"
              ? group(
                  !list?.length && h.p("No schedules for this dashboard."),
                  list?.map((s) =>
                    h.section
                      .class("delivery-schedule")
                      .key(s.id)
                      .children(
                        h.strong(
                          s.alert ? "Alert" : "Summary",
                          " · ",
                          s.destination,
                          " · ",
                          frequencies[s.frequency],
                          " · v",
                          String(s.version),
                        ),
                        h.p(
                          s.version !== board.version
                            ? "Revision changed. Create a new schedule."
                            : s.alert
                              ? tileName(s.tiles[0]) +
                                " · " +
                                reductions[s.alert.reduction] +
                                " of " +
                                s.alert.column +
                                " · " +
                                comparisons[s.alert.comparison] +
                                " " +
                                s.alert.threshold
                              : s.tiles.map(tileName).join(", "),
                        ),
                        h.p(
                          s.paused && s.status !== "Paused" && "Paused · ",
                          s.status,
                          s.lastValue !== undefined && " · last value " + s.lastValue,
                          !!s.checked && [h.br, "Checked ", new Date(s.checked * 1000).toLocaleString()],
                          !!s.sent && [h.br, "Sent ", new Date(s.sent * 1000).toLocaleString()],
                          !!s.next && [h.br, "Next check ", new Date(s.next * 1000).toLocaleString()],
                        ),
                        h.div.class("inline studio-wrap").children(
                          confirmation === s.id
                            ? [
                                h.button
                                  .attr("type", "button")
                                  .disabled(busy)
                                  .on("click", DeliveryDialogMessage.ClickedCancelRemoval())
                                  .children("Cancel"),
                                h.button
                                  .attr("type", "button")
                                  .class("danger")
                                  .disabled(busy)
                                  .on("click", DeliveryDialogMessage.ConfirmedRemoval({ id: s.id }))
                                  .children("Confirm removal"),
                              ]
                            : [
                                (!s.paused || s.version === board.version) &&
                                  h.button
                                    .attr("type", "button")
                                    .disabled(busy)
                                    .on(
                                      "click",
                                      s.paused
                                        ? DeliveryDialogMessage.ClickedResume({ id: s.id })
                                        : DeliveryDialogMessage.ClickedPause({ id: s.id }),
                                    )
                                    .children(s.paused ? "Resume" : "Pause"),
                                h.button
                                  .attr("type", "button")
                                  .class("ghost")
                                  .disabled(busy)
                                  .on("click", DeliveryDialogMessage.ClickedRemove({ id: s.id }))
                                  .children("Remove"),
                              ],
                        ),
                      ),
                  ),
                )
              : !data.destinations.length
                ? Alert(h, {
                    children: [
                      "Ask the deployment owner to configure an approved Slack, email relay or webhook destination for",
                      " ",
                      session.env,
                      " in WAYSTONE_DELIVERY and WEBHOOK_HOSTS.",
                    ],
                  })
                : board.archived || !available.length
                  ? h.p("Choose an active dashboard with a local report.")
                  : h.form
                      .class("stack")
                      .on("submit", DeliveryDialogMessage.SubmittedSchedule())
                      .children(
                        h.fieldset
                          .disabled(busy)
                          .class("stack")
                          .children(
                            alert
                              ? group(
                                  h.label(
                                    "Report",
                                    h.select
                                      .value(String(index))
                                      .on("change", (e) =>
                                        DeliveryDialogMessage.SelectedReport({ index: Number(e.value) }),
                                      )
                                      .children(
                                        available.map(({ index }) =>
                                          h.option
                                            .attr("value", String(index))
                                            .key(String(index))
                                            .children(tileName(index)),
                                        ),
                                      ),
                                  ),
                                  h.div.class("studio-fields").children(
                                    h.label(
                                      "Numeric column",
                                      h.input
                                        .attr("required", "")
                                        .attr("maxlength", "128")
                                        .value(column)
                                        .attr("list", "delivery-columns")
                                        .on("input", (e) =>
                                          DeliveryDialogMessage.UpdatedColumn({ column: e.value }),
                                        ),
                                      h.datalist
                                        .attr("id", "delivery-columns")
                                        .children(
                                          sample?.columns.map((name) =>
                                            h.option.attr("value", name).key(name),
                                          ),
                                        ),
                                    ),
                                    h.label(
                                      "Aggregation",
                                      h.select
                                        .value(reduction)
                                        .on("change", (e) =>
                                          Schema.is(Reduction)(e.value)
                                            ? DeliveryDialogMessage.SelectedReduction({ reduction: e.value })
                                            : undefined,
                                        )
                                        .children(
                                          Object.entries(reductions).map(([key, label]) =>
                                            h.option.attr("value", key).key(key).children(label),
                                          ),
                                        ),
                                    ),
                                  ),
                                  h.div.class("studio-fields").children(
                                    h.label(
                                      "Condition",
                                      h.select
                                        .value(comparison)
                                        .on("change", (e) =>
                                          Schema.is(Comparison)(e.value)
                                            ? DeliveryDialogMessage.SelectedComparison({
                                                comparison: e.value,
                                              })
                                            : undefined,
                                        )
                                        .children(
                                          Object.entries(comparisons).map(([key, label]) =>
                                            h.option.attr("value", key).key(key).children(label),
                                          ),
                                        ),
                                    ),
                                    h.label(
                                      "Threshold",
                                      h.input
                                        .attr("required", "")
                                        .attr("type", "number")
                                        .attr("step", "any")
                                        .value(threshold)
                                        .on("input", (e) =>
                                          DeliveryDialogMessage.UpdatedThreshold({ threshold: e.value }),
                                        ),
                                    ),
                                  ),
                                  h.p(
                                    "Notify once when the condition becomes true. A normal reading resets the alert.",
                                    " ",
                                    comparison === "anomaly"
                                      ? "Uses the previous 5–12 readings."
                                      : comparison === "up" || comparison === "down"
                                        ? "Compares with the previous reading. A zero baseline skips the comparison."
                                        : "",
                                  ),
                                  h.div
                                    .class("inline studio-wrap")
                                    .children(
                                      h.button
                                        .attr("type", "button")
                                        .on("click", DeliveryDialogMessage.ClickedCheck())
                                        .children("Check current value"),
                                      preview.waiting && h.small("Checking…"),
                                      preview._tag === "Failure" &&
                                        Alert(h, { children: failureMessage(preview.cause) }),
                                      sample && Sample(h, { result: sample, rule }),
                                    ),
                                )
                              : group(
                                  h.p(
                                    "Send each selected report’s title and up to three numbers from its last row. Reports without numbers show a row count.",
                                  ),
                                  h.div.class("delivery-reports").children(
                                    available.map(({ index }) =>
                                      h.label.key(String(index)).children(
                                        h.input
                                          .attr("type", "checkbox")
                                          .checked(tiles.includes(index))
                                          .on("input", (e) =>
                                            DeliveryDialogMessage.ToggledReport({
                                              index,
                                              checked: e.checked,
                                            }),
                                          ),
                                        tileName(index),
                                      ),
                                    ),
                                  ),
                                ),
                            h.label(
                              "Destination",
                              h.select
                                .attr("required", "")
                                .value(destination)
                                .on("change", (e) =>
                                  DeliveryDialogMessage.SelectedDestination({ destination: e.value }),
                                )
                                .children(
                                  h.option.attr("value", "").children("Choose an approved destination"),
                                  data.destinations.map(({ name, kind }) =>
                                    h.option
                                      .attr("value", name)
                                      .key(name)
                                      .children(name, " · ", kind === "email" ? "Email relay" : kind),
                                  ),
                                ),
                            ),
                            h.div.class("studio-fields").children(
                              h.label(
                                "Frequency",
                                h.select
                                  .value(frequency)
                                  .on("change", (e) =>
                                    Schema.is(Frequency)(e.value)
                                      ? DeliveryDialogMessage.SelectedFrequency({ frequency: e.value })
                                      : undefined,
                                  )
                                  .children(
                                    Object.entries(frequencies).map(([key, label]) =>
                                      h.option.attr("value", key).key(key).children(label),
                                    ),
                                  ),
                              ),
                              h.label(
                                "First check (UTC, optional)",
                                h.input
                                  .attr("type", "datetime-local")
                                  .value(start)
                                  .on("input", (e) => DeliveryDialogMessage.UpdatedStart({ start: e.value })),
                              ),
                            ),
                            h.p(
                              "Leave the time blank to start on the next cron run. Uses saved filters and defaults. Saving a new revision stops this schedule. Unsupported dashboard filters pause delivery.",
                            ),
                            h.button
                              .class("primary")
                              .attr("type", "submit")
                              .disabled(!alert && !tiles.length)
                              .children(alert ? "Create alert" : "Schedule summary"),
                          ),
                      ),
      ),
    })
  },
}).pipe(Component.provide([ChangeSubscription.layer, ListSubscriptions.layer, PreviewAlert.layer]))

const DashboardDeliveryMessage = UiSchema.TaggedEnum({ ClickedSubscribe: {}, RequestedCloseDialog: {} })
export const DashboardDelivery = Html.component({
  name: "DashboardDelivery",
  props: DeliveryProps,
  model: Schema.Struct({ open: Schema.Boolean }),
  message: DashboardDeliveryMessage,
}).make({
  init: () => ({ open: false }),
  update: {
    ClickedSubscribe: ($) => $.evolve({ open: true }),
    RequestedCloseDialog: ($) => $.evolve({ open: false }),
  },
  view: (h, { open }) =>
    h.div.class("inline").children(
      h.button
        .attr("type", "button")
        .on("click", DashboardDeliveryMessage.ClickedSubscribe())
        .children(Bell(h), "Subscribe"),
      open &&
        DeliveryDialog(h, {
          props: h.props,
          onEmit: { RequestedClose: () => DashboardDeliveryMessage.RequestedCloseDialog() },
        }),
    ),
})

function Sample<M>(h: UI<M>, { result, rule }: { result: Result; rule: AlertRule }) {
  if (result.ignored?.length)
    return h.span
      .attr("role", "status")
      .children(
        "This report ignores ",
        result.ignored.join(", "),
        ". Remove these dashboard filters before subscribing.",
      )
  try {
    const { value } = evaluateAlert(rule, result, { history: [], firing: false })
    return h.span.attr("role", "status").children("Current value · ", String(value))
  } catch {
    return h.span
      .attr("role", "status")
      .children("Select a numeric column from a complete report. Columns · ", result.columns.join(", "))
  }
}
