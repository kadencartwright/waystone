import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Result, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { group, SelectDefault } from "./view"
import { failureMessage } from "./effects"
import { ConfigSchema, ConsoleApi, RequestError, Session } from "./api"
import { Plus } from "./icons"
import pilot from "../../examples/share.json"
import type { Config } from "../core/types.js"
import { validateConfig } from "../core/validation.js"
import { metricsFor, isNumeric, type EventRule, type Measurement } from "../core/measurement.js"
import { Alert, Heading, Modal, pretty, errorText, ResourceState } from "./ui"

const Delivery = Schema.Struct({
  connected: Schema.Boolean,
  delivered: Schema.Number,
  lanes: Schema.Array(
    Schema.Struct({
      lane: Schema.String,
      pending: Schema.Number,
      oldest: Schema.Number,
      stopped: Schema.Number,
      lastError: Schema.NullOr(Schema.Number),
    }),
  ),
  standaloneBuffer: Schema.Struct({
    maxBytes: Schema.Number,
    retentionSeconds: Schema.Number,
    evicted: Schema.Number,
  }),
})

class GetDelivery extends Query.Service<GetDelivery>()("events/GetDelivery", {
  args: { session: Session },
  success: Delivery,
  staleTime: 0,
  error: RequestError,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { request } = yield* ConsoleApi
      return ({ session }) => request<typeof Delivery.Type>(session, "exports")
    }),
  )
}
const RefreshDelivery = Command.make("events/RefreshDelivery", { args: { session: Session } }, (args) =>
  GetDelivery.invalidate(args).pipe(Effect.as(Component.noop)),
)
const DeliveryPanelMessage = UiSchema.TaggedEnum({
  ClickedRefresh: {},
  ClickedSend: {},
  ClickedRetry: {},
  SucceededDrainExports: { delivered: Schema.Number },
  FailedDrainExports: { reason: Schema.String },
})
class DrainExports extends Command.Service<DrainExports>()("events/DrainExports", {
  args: { session: Session, op: Schema.Literals(["flush", "retry"]) },
  success: DeliveryPanelMessage,
  mode: "queue",
  invalidates: ({ session }) => [GetDelivery.entry({ session })],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { request } = yield* ConsoleApi
      return ({ session, op }) =>
        request<typeof Delivery.Type>(session, "exports", { op }, "POST").pipe(
          Effect.map(({ delivered }) => DeliveryPanelMessage.SucceededDrainExports({ delivered })),
          Effect.catchCause((cause) =>
            Effect.succeed(DeliveryPanelMessage.FailedDrainExports({ reason: failureMessage(cause) })),
          ),
        )
    }),
  )
}

const DeliveryPanel = Html.component({
  name: "DeliveryPanel",
  props: Schema.Struct({ session: Session }),
  model: Schema.Struct({ notice: Schema.String, error: Schema.String }),
  queries: { delivery: { query: GetDelivery, args: ({ props }) => props } },
  message: DeliveryPanelMessage,
})
  .make({
    init: () => ({ notice: "", error: "" }),
    update: {
      ClickedRefresh: ($) => $.run(RefreshDelivery.make($.props)),
      ClickedSend: ($) =>
        $.evolve({ notice: "", error: "" }).run(DrainExports.make({ ...$.props, op: "flush" })),
      ClickedRetry: ($) =>
        $.evolve({ notice: "", error: "" }).run(DrainExports.make({ ...$.props, op: "retry" })),
      SucceededDrainExports: ($, { delivered }) => $.evolve({ notice: `Delivered ${delivered} rows.` }),
      FailedDrainExports: ($, { reason }) => $.evolve({ error: reason }),
    },
    view: (h, { notice, error }) => {
      const status = h.queries.delivery
      const busy = h.isRunning(DrainExports)
      const retry = DeliveryPanelMessage.ClickedRefresh()
      return h.section.class("card pad stack").children(
        h.div
          .class("between")
          .children(h.h2("Lake delivery"), h.button.on("click", retry).children("Refresh")),
        !AsyncResult.isSuccess(status)
          ? ResourceState(h, {
              retry,
              error: AsyncResult.isFailure(status) ? failureMessage(status.cause) : undefined,
            })
          : group(
              h.p(
                status.value.connected
                  ? "Connected to the ingestion Worker."
                  : `No bridge configured. D1 buffers up to ${status.value.standaloneBuffer.maxBytes / 1048576} MiB for ${status.value.standaloneBuffer.retentionSeconds / 3600} hours.`,
              ),
              status.value.standaloneBuffer.evicted > 0 &&
                Alert(h, {
                  children: `${status.value.standaloneBuffer.evicted} rows expired or exceeded the disconnected buffer limit.`,
                }),
              status.value.lanes.length === 0
                ? h.small("Queue empty")
                : status.value.lanes.map((l) =>
                    h.div
                      .key(l.lane)
                      .children(
                        h.strong(l.lane === "facts" ? "Experiment and release records" : "Product events"),
                        h.p(
                          String(l.pending),
                          " queued · ",
                          String(l.stopped),
                          " stopped · oldest",
                          " ",
                          new Date(1000 * l.oldest).toLocaleString(),
                        ),
                        l.lastError !== null &&
                          h.small("Delivery error ", String(l.lastError || "· connection failed")),
                      ),
                  ),
              status.value.connected &&
                h.div
                  .class("wrap")
                  .children(
                    h.button
                      .disabled(busy)
                      .on("click", DeliveryPanelMessage.ClickedSend())
                      .children("Send ready rows"),
                    h.button
                      .disabled(busy)
                      .on("click", DeliveryPanelMessage.ClickedRetry())
                      .children("Retry failed rows"),
                  ),
            ),
        notice && Alert(h, { success: true, children: notice }),
        error && Alert(h, { children: error }),
      )
    },
  })
  .pipe(Component.provide([GetDelivery.layer, DrainExports.layer]))

const Activity = Schema.Struct({
  occurred: Schema.Number,
  event: Schema.String,
  source: Schema.String,
  version: Schema.Number,
  decisions: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      variant: Schema.String,
      version: Schema.Number,
      verified: Schema.Boolean,
    }),
  ),
  warnings: Schema.Array(Schema.String),
  accepted: Schema.Array(Schema.String),
})
const ActivityPanelMessage = UiSchema.TaggedEnum({
  UpdatedIdentity: {},
  SubmittedLookup: { id: Schema.String },
  SucceededLookupActivity: { events: Schema.Array(Activity) },
  FailedLookupActivity: { reason: Schema.String },
})

// A person's event history belongs to this explicit lookup, never the query cache.
class LookupActivity extends Command.Service<LookupActivity>()("events/LookupActivity", {
  args: { session: Session, id: Schema.String },
  success: ActivityPanelMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { request } = yield* ConsoleApi
      return ({ session, id }) =>
        request<{ events: (typeof Activity.Type)[] }>(session, "journey", { id }, "POST").pipe(
          Effect.map(({ events }) => ActivityPanelMessage.SucceededLookupActivity({ events })),
          Effect.catchCause((cause) =>
            Effect.succeed(ActivityPanelMessage.FailedLookupActivity({ reason: failureMessage(cause) })),
          ),
        )
    }),
  )
}

const ActivityPanel = Html.component({
  name: "ActivityPanel",
  props: Schema.Struct({ session: Session }),
  model: Schema.Struct({ events: Schema.NullOr(Schema.Array(Activity)), error: Schema.String }),
  message: ActivityPanelMessage,
})
  .make({
    init: () => ({ events: null, error: "" }),
    update: {
      UpdatedIdentity: () => ({ events: null, error: "" }),
      SubmittedLookup: ($, { id }) =>
        $.set({ events: null, error: "" }).run(LookupActivity.make({ ...$.props, id })),
      SucceededLookupActivity: ($, { events }) => $.evolve({ events }),
      FailedLookupActivity: ($, { reason }) => $.evolve({ error: reason }),
    },
    view: (h, { events, error }) => {
      const busy = h.isRunning(LookupActivity)
      return h.section.class("card pad stack").children(
        h.h2("Recent activity"),
        h.p(
          "Look up the last 100 product events received through this environment in 72 hours. Each distinct ID has its own history.",
        ),
        h.form
          .on("submit", ({ fields }) => ActivityPanelMessage.SubmittedLookup({ id: fields.id }))
          .class("inline bottom")
          .children(
            h.label
              .class("grow")
              .children(
                "Distinct ID",
                h.input
                  .attr("name", "id")
                  .attr("autocomplete", "off")
                  .attr("required", "")
                  .disabled(busy)
                  .on("input", ActivityPanelMessage.UpdatedIdentity()),
              ),
            h.button.disabled(busy).children("Look up"),
          ),
        error && Alert(h, { children: error }),
        events?.length === 0 && h.p("No matching events in the last 72 hours."),
        events?.map((r, i) =>
          h.div
            .class("stack")
            .key(String(i))
            .children(
              h.div(
                h.small(
                  new Date(r.occurred).toLocaleString(),
                  " · ",
                  r.source,
                  " · validated against v",
                  String(r.version),
                ),
                h.h3(r.event),
                r.decisions.map((d) =>
                  h.p
                    .key(d.key)
                    .children(
                      d.key,
                      " → ",
                      d.variant,
                      " · served v",
                      String(d.version),
                      " · ",
                      d.verified ? "verified" : "unverified",
                    ),
                ),
                r.accepted.map((s) => h.span.class("badge").key(s).children(s)),
              ),
              r.warnings.map((w) => Alert(h, { children: w }).key(w)),
            ),
        ),
      )
    },
  })
  .pipe(Component.provide(LookupActivity.layer))

// Keep identifiers in the dialog state so edits always apply to current props,
// even when a restored draft contains fresh objects for the same definitions.
const Editing = UiSchema.TaggedEnum({
  Definition: { ref: Schema.String },
  Mapping: { id: Schema.String },
})
const EventsMessage = UiSchema.TaggedEnum({
  ClickedNew: {},
  ClickedLoadPilot: {},
  ClickedEdit: { ref: Schema.String },
  ClickedMap: { id: Schema.String },
  ClickedRemove: {},
  ClickedManual: {},
  RequestedCloseDialog: {},
  SubmittedDefinition: { fields: Schema.Record(Schema.String, Schema.String) },
})
const EventsEvents = UiSchema.TaggedEnum({ RequestedConfig: { config: ConfigSchema } })

function withPilot(config: Config): Config {
  if (
    config.flags.some((f) => f.key === pilot.flags[0].key) ||
    Object.hasOwn(config.segments, "plus-members") ||
    Object.keys(pilot.events).some((k) => Object.hasOwn(config.events ?? {}, k))
  )
    throw Error("A sharing pilot flag, segment or event definition already exists.")
  const sample = validateConfig(pilot)
  return {
    ...config,
    flags: [...config.flags, ...sample.flags],
    segments: { ...config.segments, ...sample.segments },
    events: { ...config.events, ...sample.events },
  }
}

function withMeasurement(config: Config, id: string, measurement?: Measurement): Config {
  return {
    ...config,
    flags: config.flags.map((f) => {
      if (f.experiment?.id !== id) return f
      const { measurement: previous, ...experiment } = f.experiment
      return { ...f, experiment: measurement ? { ...experiment, measurement } : experiment }
    }),
  }
}

function saveDefinition(
  config: Config,
  edit: typeof Editing.Type,
  fields: Readonly<Record<string, string>>,
): Config {
  const field = (name: string) => fields[name]?.trim() ?? ""
  if (edit._tag === "Mapping") {
    const study = config.flags.find((f) => f.experiment?.id === edit.id)?.experiment
    if (!study) throw Error("The experiment has changed. Reopen this dialog.")
    return withMeasurement(config, study.id, {
      exposure: field("exposure"),
      ...(field("activation") && { activation: field("activation") }),
      latenessMinutes: Number(field("late")),
      outcomes: Object.fromEntries(metricsFor(study).map((m) => [m.key, field("outcome-" + m.key)])),
    })
  }
  const ref = edit.ref || field("key")
  if (!edit.ref && Object.hasOwn(config.events ?? {}, ref)) throw Error("Choose a unique definition key.")
  const source = field("source")
  if (source !== "server" && source !== "browser" && source !== "either") throw Error("Choose a producer.")
  const next: EventRule = { event: field("event"), source }
  if (field("where")) next.where = JSON.parse(field("where"))
  if (field("value")) next.valueProperty = field("value")
  if (field("id")) next.idProperty = field("id")
  return { ...config, events: { ...config.events, [ref]: next } }
}

export const Events = Html.component({
  name: "Events",
  props: Schema.Struct({
    config: ConfigSchema,
    session: Session,
    admin: Schema.Boolean,
    readOnly: Schema.Boolean,
  }),
  model: Schema.Struct({ edit: Schema.NullOr(Editing), error: Schema.String }),
  message: EventsMessage,
  events: EventsEvents,
}).make({
  init: () => ({ edit: null, error: "" }),
  update: ($, message) => {
    const { config } = $.props
    const { edit } = $.model
    const apply = (build: () => Config) =>
      Result.match(
        Result.try(() => validateConfig(build())),
        {
          onSuccess: (config) =>
            $.set({ edit: null, error: "" }).emit(EventsEvents.RequestedConfig({ config })),
          onFailure: (err) => $.evolve({ error: errorText(err) }),
        },
      )
    return EventsMessage.match(message, {
      ClickedNew: () => $.set({ edit: Editing.Definition({ ref: "" }), error: "" }),
      ClickedEdit: ({ ref }) => $.set({ edit: Editing.Definition({ ref }), error: "" }),
      ClickedMap: ({ id }) => $.set({ edit: Editing.Mapping({ id }), error: "" }),
      ClickedLoadPilot: () => apply(() => withPilot(config)),
      RequestedCloseDialog: () => $.set({ edit: null, error: "" }),
      ClickedManual: () =>
        edit?._tag === "Mapping" ? apply(() => withMeasurement(config, edit.id)) : $.model,
      ClickedRemove: () => {
        if (edit?._tag !== "Definition") return $.model
        const { [edit.ref]: removed, ...events } = config.events ?? {}
        return apply(() => ({ ...config, events }))
      },
      SubmittedDefinition: ({ fields }) =>
        edit ? apply(() => saveDefinition(config, edit, fields)) : $.model,
    })
  },
  view: (h, { edit, error }) => {
    const { config, admin, readOnly, session } = h.props
    const events = config.events ?? {}
    const studies = config.flags.flatMap((f) => (f.experiment ? [f.experiment] : []))
    const study = edit?._tag === "Mapping" ? studies.find((s) => s.id === edit.id) : undefined
    const ref = edit?._tag === "Definition" ? edit.ref : ""
    const rule = ref ? events[ref] : undefined
    const select = (label: string, name: string, value?: string, numeric = false) =>
      h.label.key(name).children(
        label,
        h.select
          .attr("name", name)
          .onMount(SelectDefault({ value: value ?? "" }))
          .attr("required", name !== "activation" ? "" : undefined)
          .children(
            h.option
              .attr("value", "")
              .children(name === "activation" ? "Start the window at exposure" : "Choose a definition"),
            Object.entries(events)
              .filter(([, r]) => !!r.valueProperty === numeric)
              .map(([k, r]) => h.option.attr("value", k).key(k).children(k, " · ", r.source)),
          ),
      )
    return h.div.class("stack").children(
      Heading(h, {
        title: "Event catalog",
        subtitle: "Define what counts as an exposure or outcome, then publish those rules with the flag.",
        children:
          !readOnly &&
          h.button
            .class("primary")
            .on("click", EventsMessage.ClickedNew())
            .children(Plus(h), "New definition"),
      }),
      error && !edit && Alert(h, { children: error }),
      Object.keys(events).length === 0
        ? h.section
            .class("card pad stack")
            .children(
              h.h2("Start with Share and Unlock"),
              h.p(
                "Test two defaults for a sharing option. Count enabled views, successful links and failures over 24 hours. The example adds three definitions, a segment and one experiment to your draft.",
              ),
              !readOnly &&
                h.button
                  .class("start")
                  .on("click", EventsMessage.ClickedLoadPilot())
                  .children("Load sharing pilot"),
            )
        : Object.entries(events).map(([ref, r]) =>
            h.section
              .class("card pad stack")
              .key(ref)
              .children(
                h.div.class("between").children(
                  h.div.class("grow").children(h.div.class("eyebrow").children(ref), h.h2(r.event)),
                  !readOnly &&
                    h.button
                      .attr("aria-label", "Edit " + ref)
                      .on("click", EventsMessage.ClickedEdit({ ref }))
                      .children("Edit"),
                ),
                h.div(
                  h.span.class("badge").children(r.source === "either" ? "Server or browser" : r.source),
                  Object.entries(r.where ?? {}).map(([k, v]) =>
                    h.span.class("badge mono").key(k).children(k, " = ", JSON.stringify(v)),
                  ),
                  r.valueProperty &&
                    h.p("Value from ", r.valueProperty, " · deduplicate by ", r.idProperty ?? "event ID"),
                ),
              ),
          ),
      h.section.class("card pad stack").children(
        h.h2("Experiment measurement"),
        h.p(
          "Published designs lock their definitions. Use a new experiment ID when changing a running study.",
        ),
        !studies.length && h.p("Create an experiment to connect its metrics here."),
        studies.map((s) =>
          h.div
            .class("between")
            .key(s.id)
            .children(
              h.div.class("grow").children(
                h.h3(s.id),
                s.measurement
                  ? group(
                      h.p("Exposure · ", s.measurement.exposure),
                      s.measurement.activation && h.p("Activation · ", s.measurement.activation),
                      metricsFor(s).map((m) =>
                        h.p.key(m.key).children(m.key, " · ", s.measurement!.outcomes[m.key]),
                      ),
                      h.small(
                        String(s.windowHours),
                        "h window + ",
                        String(s.measurement.latenessMinutes ?? 0),
                        " min grace",
                      ),
                    )
                  : h.p("Manual measurement"),
              ),
              !readOnly &&
                h.button.on("click", EventsMessage.ClickedMap({ id: s.id })).children("Map events"),
            ),
        ),
      ),
      admin && [DeliveryPanel(h, { props: { session } }), ActivityPanel(h, { props: { session } })],
      edit &&
        Modal(h, {
          title: study ? "Map events to " + study.id : rule ? "Edit definition" : "New definition",
          close: EventsMessage.RequestedCloseDialog(),
          children: h.form
            .class("modal-body stack")
            .on("submit", ({ fields }) => EventsMessage.SubmittedDefinition({ fields }))
            .children(
              study
                ? group(
                    select("Exposure", "exposure", study.measurement?.exposure),
                    select("Activation (optional)", "activation", study.measurement?.activation),
                    h.small(
                      "With activation, only units activating within ",
                      String(study.windowHours),
                      " hours of exposure enter the report. Their outcome window then runs for ",
                      String(study.windowHours),
                      " hours. Choose a trigger unaffected by the variant.",
                    ),
                    metricsFor(study).map((m) =>
                      select(m.key, "outcome-" + m.key, study.measurement?.outcomes[m.key], isNumeric(m)),
                    ),
                    h.label(
                      "Allow late outcomes for (minutes)",
                      h.input
                        .attr("type", "number")
                        .attr("min", "0")
                        .attr("max", "1440")
                        .attr("name", "late")
                        .prop("defaultValue", String(study.measurement?.latenessMinutes ?? 0))
                        .attr("required", ""),
                    ),
                    h.p(
                      "Enrollment requires a verified rendered decision. Reports wait for the full window and grace period.",
                    ),
                    study.measurement &&
                      h.button
                        .attr("type", "button")
                        .on("click", EventsMessage.ClickedManual())
                        .children("Use manual measurement"),
                  )
                : [
                    h.label(
                      "Definition key",
                      h.input
                        .attr("name", "key")
                        .attr("required", "")
                        .prop("defaultValue", ref)
                        .attr("readonly", !!ref ? "" : undefined)
                        .attr("placeholder", "order-placed-v1"),
                    ),
                    h.label(
                      "Event name",
                      h.input
                        .attr("required", "")
                        .attr("name", "event")
                        .prop("defaultValue", rule?.event)
                        .attr("placeholder", "Order placed"),
                    ),
                    h.label(
                      "Producer",
                      h.select
                        .attr("name", "source")
                        .onMount(SelectDefault({ value: rule?.source ?? "server" }))
                        .children(
                          h.option.attr("value", "server").children("Server"),
                          h.option.attr("value", "browser").children("Browser"),
                          h.option.attr("value", "either").children("Server or browser"),
                        ),
                    ),
                    h.label(
                      "Required properties (JSON)",
                      h.textarea
                        .attr("name", "where")
                        .prop("defaultValue", rule?.where ? pretty(rule.where) : "")
                        .attr("placeholder", '{"succeeded":true}'),
                    ),
                    h.p(
                      "Match every listed property exactly. For numeric outcomes, choose a value property and optionally a business ID for deduplication.",
                    ),
                    h.div
                      .class("columns")
                      .children(
                        h.label(
                          "Value property",
                          h.input.attr("name", "value").prop("defaultValue", rule?.valueProperty),
                        ),
                        h.label(
                          "Business ID property",
                          h.input.attr("name", "id").prop("defaultValue", rule?.idProperty),
                        ),
                      ),
                    ref &&
                      h.button
                        .class("danger")
                        .attr("type", "button")
                        .on("click", EventsMessage.ClickedRemove())
                        .children("Remove definition"),
                  ],
              error && Alert(h, { children: error }),
              h.button.class("primary").children("Save to draft"),
            ),
        }),
    )
  },
})
