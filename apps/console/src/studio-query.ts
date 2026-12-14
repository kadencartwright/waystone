import { group } from "./view"
import { Clock, Effect, Redacted, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Component, Command, UiSchema, Query, Subscription } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { validateInput, SelectText, failureMessage } from "./effects"
import { ConsoleApi, ConfigSchema, Session, RequestError } from "./api"
import { ChartMode, ValueFormat } from "./chart-schema"
import { isEventMetric, type Insight } from "@waystone/core/insights"
import {
  Braces,
  ChevronRight,
  CirclePlus,
  Database,
  FlaskConical,
  Play,
  Plus,
  RotateCcw,
  Snowflake,
  SquareTerminal,
} from "./icons"
import { validateConfig } from "@waystone/core/engine"
import type { Params, QuerySpec, Values } from "@waystone/core/studio"
import { Alert, Modal, pretty } from "./ui"
import {
  ChartType,
  FormatType,
  Identifier,
  Output,
  ParameterValues,
  identifier,
  namePattern,
  QuerySchema,
  SavedSchema,
  TileSchema,
  ValuesSchema,
  ResultSchema,
  ref,
  type Saved,
  StudioProps,
} from "./studio-ui"
import { InsightBuilder, newTrend, displayChange } from "./studio-insight"
import { SqlEditor } from "./sql-editor"
import { parameterNames } from "./sql-tokens"

const eventsSQL = "SELECT event AS label, count(*) AS value\nFROM events\nGROUP BY event\nORDER BY value DESC"
const baseQuery = () => ({ name: "", title: "", ttlSeconds: 300, params: {} })
export type TableSeed = { table: string; engine: "iceberg" | "local" }
function blank(visual: boolean, from?: TableSeed): QuerySpec {
  if (visual) return { ...baseQuery(), chart: "line", insight: newTrend() }
  return {
    ...baseQuery(),
    chart: "table",
    sql: from ? 'SELECT * FROM "' + from.table + '" LIMIT 100' : eventsSQL,
    ...(from?.engine === "local" ? {} : { engine: "iceberg" as const }),
  }
}

const engineLabel = (q: QuerySpec) =>
  q.engine === "iceberg" ? "Iceberg" : q.engine === "basin" ? "Approved Basin report" : "Local SQLite"

const EndpointProps = Schema.Struct({ session: Session, query: SavedSchema, values: ValuesSchema })
const Secret = Schema.Redacted(Schema.String, { disallowJsonEncode: true })
const EndpointMessage = UiSchema.TaggedEnum({
  ClickedReveal: {},
  ClickedRevoke: {},
  RequestedClose: {},
  SucceededReveal: { key: Secret },
  SucceededRevoke: {},
  CancelledRevoke: {},
  FailedKeyChange: { error: Schema.String },
})
const EndpointEvents = UiSchema.TaggedEnum({ RequestedClose: {} })
const EndpointKey = Schema.Struct({ key: Schema.String })
const AudienceRef = Schema.Struct({ ref: Schema.String })
const SavedVersion = Schema.Struct({ version: Schema.Number })
const EventMapping = Schema.Struct({
  ref: Schema.String,
  rule: Schema.Struct({ event: Schema.String, source: Schema.Literal("either") }),
})
const VersionArgs = { session: Session, name: Schema.String, version: Schema.Number }
class ChangeKey extends Command.Service<ChangeKey>()("queries/ChangeKey", {
  args: { ...VersionArgs, revoke: Schema.Boolean },
  success: EndpointMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { post, run } = yield* ConsoleApi
      return ({ session, name, version, revoke }) =>
        Effect.gen(function* () {
          if (revoke) {
            if (
              !window.confirm(
                "Revoke the current key for " +
                  ref({ name, version }) +
                  "? Apps using it will lose access immediately.",
              )
            )
              return EndpointMessage.CancelledRevoke()
            yield* post(session, { op: "revoke", name, version })
            return EndpointMessage.SucceededRevoke()
          }
          const { key } = yield* run(EndpointKey)(session, { op: "key", name, version })
          return EndpointMessage.SucceededReveal({ key: Redacted.make(key) })
        }).pipe(
          Effect.catchCause((c) =>
            Effect.succeed(EndpointMessage.FailedKeyChange({ error: failureMessage(c) })),
          ),
        )
    }),
  )
}
const EndpointDef = Html.component({
  name: "Endpoint",
  props: EndpointProps,
  restore: false,
  events: EndpointEvents,
  message: EndpointMessage,
  model: Schema.Struct({ secret: Schema.NullOr(Secret), revoked: Schema.Boolean, error: Schema.String }),
})
const changeKey = (revoke: boolean) =>
  EndpointDef.update(($) => {
    const {
      session,
      query: { name, version },
    } = $.props
    return $.evolve({ error: "" }).run(ChangeKey.make({ session, name, version, revoke }))
  })
const Endpoint = EndpointDef.make({
  init: () => ({ secret: null, revoked: false, error: "" }),
  update: {
    ClickedReveal: changeKey(false),
    ClickedRevoke: changeKey(true),
    SucceededReveal: ($, { key }) => $.evolve({ secret: key }),
    SucceededRevoke: ($) => $.evolve({ secret: null, revoked: true }),
    FailedKeyChange: ($, { error }) => $.evolve({ error }),
    CancelledRevoke: ($) => $.model,
    RequestedClose: ($) => $.emit(EndpointEvents.RequestedClose()),
  },
  view: (h, { secret, revoked, error }) => {
    const { session, query, values } = h.props
    const key = secret ? Redacted.value(secret) : ""
    const busy = h.isRunning(ChangeKey)
    const close = EndpointMessage.RequestedClose()
    const body = {
      version: query.version,
      values: Object.fromEntries(
        Object.entries(query.params).map(([name, type]) => [
          name,
          values[name] ?? { boolean: false, text: "", number: 0 }[type],
        ]),
      ),
    }
    return Modal(h, {
      title: "Query endpoint",
      label: ref(query),
      close,
      wide: true,
      children: h.div.class("modal-body stack").children(
        h.p("Send this request from a trusted server. Keep the version key in a secret store."),
        h.label(
          "POST",
          h.input
            .class("mono")
            .attr("readonly", "")
            .onMount(SelectText())
            .value(location.origin + "/v1/" + session.env + "/queries/" + query.name),
        ),
        h.label(
          "JSON body",
          h.textarea.attr("readonly", "").attr("rows", "7").value(pretty(body)).onMount(SelectText()),
        ),
        h.small(
          "Send Content-Type application/json and an Authorization header with Bearer followed by the key.",
        ),
        error && Alert(h, { children: error }),
        revoked &&
          Alert(h, {
            success: true,
            children: "Revoked the previous key. Reveal the new key to update your app.",
          }),
        key
          ? h.label(
              "Version key",
              h.input.class("mono").attr("readonly", "").value(key).onMount(SelectText()),
            )
          : h.button
              .class("start")
              .disabled(busy)
              .on("click", EndpointMessage.ClickedReveal())
              .children("Reveal version key"),
        h.button
          .class("danger")
          .disabled(busy || revoked)
          .on("click", EndpointMessage.ClickedRevoke())
          .children("Revoke current key"),
      ),
    })
  },
}).pipe(Component.provide(ChangeKey.layer))

const FreezeMessage = UiSchema.TaggedEnum({
  UpdatedKey: { key: Schema.String },
  SubmittedAudience: {},
  RequestedClose: {},
  SucceededFreezeAudience: { ref: Schema.String },
  FailedFreezeAudience: { error: Schema.String },
})
const FreezeEvents = UiSchema.TaggedEnum({ RequestedClose: {}, Created: { ref: Schema.String } })
class FreezeAudience extends Command.Service<FreezeAudience>()("queries/FreezeAudience", {
  args: { ...VersionArgs, key: Schema.String, values: ValuesSchema },
  success: FreezeMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { run } = yield* ConsoleApi
      return ({ session, name, version, key, values }) =>
        run(AudienceRef)(session, { op: "freeze", name, version, key, values }).pipe(
          Effect.matchCause({
            onSuccess: ({ ref }) => FreezeMessage.SucceededFreezeAudience({ ref }),
            onFailure: (c) => FreezeMessage.FailedFreezeAudience({ error: failureMessage(c) }),
          }),
        )
    }),
  )
}
const Freeze = Html.component({
  name: "Freeze",
  props: EndpointProps,
  message: FreezeMessage,
  events: FreezeEvents,
  model: Schema.Struct({ key: Schema.String, error: Schema.String }),
})
  .make({
    init: () => ({ key: "", error: "" }),
    update: {
      UpdatedKey: ($, { key }) => $.evolve({ key }),
      SubmittedAudience: ($) => {
        const {
          session,
          query: { name, version },
          values,
        } = $.props
        return $.evolve({ error: "" }).run(
          FreezeAudience.make({ session, name, version, key: $.model.key, values }),
        )
      },
      SucceededFreezeAudience: ($, { ref }) => $.emit(FreezeEvents.Created({ ref })),
      FailedFreezeAudience: ($, { error }) => $.evolve({ error }),
      RequestedClose: ($) => $.emit(FreezeEvents.RequestedClose()),
    },
    view: (h, { key, error }) => {
      const { query } = h.props
      const busy = h.isRunning(FreezeAudience)
      return Modal(h, {
        title: "Freeze audience",
        label: ref(query),
        close: busy ? undefined : FreezeMessage.RequestedClose(),
        children: h.form
          .class("modal-body stack")
          .on("submit", FreezeMessage.SubmittedAudience())
          .children(
            h.p(
              "Run this version with the current parameters and save its user IDs as a fixed audience. Future results won’t change membership.",
            ),
            Identifier(h, {
              label: "Audience key",
              value: key,
              change: (key) => FreezeMessage.UpdatedKey({ key }),
            }),
            error && Alert(h, { children: error }),
            h.button.class("primary").disabled(busy).children("Create audience"),
          ),
      })
    },
  })
  .pipe(Component.provide(FreezeAudience.layer))

export type QuerySeed = TableSeed | { query: Saved; values: Values }
export const Seed = Schema.Union([
  Schema.Struct({ table: Schema.String, engine: Schema.Literals(["iceberg", "local"]) }),
  Schema.Struct({ query: SavedSchema, values: ValuesSchema }),
])
const InsightSchema = Schema.declare<Insight>(
  (x): x is Insight =>
    !!x && typeof x === "object" && "events" in x && Array.isArray(x.events) && "kind" in x,
)
const Load = Schema.Struct({
  saved: Schema.optional(SavedSchema),
  initial: QuerySchema,
  entered: Schema.optional(ValuesSchema),
  revise: Schema.optional(Schema.Boolean),
})
const ParameterType = Schema.Literals(["text", "number", "boolean"])
const EditorMessage = UiSchema.TaggedEnum({
  SelectedQuery: { id: Schema.String },
  SelectedReport: { spec: QuerySchema },
  ClickedNew: {},
  ClickedReset: {},
  ReceivedSeed: { seed: Seed },
  ConfirmedLoad: { load: Load },
  CancelledLoad: {},
  UpdatedTitle: { title: Schema.String },
  UpdatedName: { name: Schema.String },
  UpdatedSql: { sql: Schema.String },
  UpdatedInsight: { insight: InsightSchema },
  ClickedIceberg: {},
  SelectedParameterType: { name: Schema.String, type: ParameterType },
  UpdatedParameters: { values: ValuesSchema },
  SelectedFormat: { format: ValueFormat },
  SelectedChart: { chart: ChartMode },
  UpdatedTtl: { ttl: Schema.Number },
  SubmittedRun: { refresh: Schema.Boolean },
  SubmittedPublish: {},
  SubmittedTile: {},
  ClickedReload: {},
  ClickedMetric: {},
  ClickedEndpoint: {},
  ClickedFreeze: {},
  RequestedCloseDialog: {},
  CreatedAudience: { ref: Schema.String },
  SucceededExecuteQuery: { result: ResultSchema },
  FailedExecuteQuery: { error: Schema.String },
  SucceededPublishQuery: { query: SavedSchema },
  FailedPublishQuery: { error: Schema.String },
  SucceededMapMetric: { config: ConfigSchema, notice: Schema.String },
  FailedMapMetric: { error: Schema.String },
})
const EditorEvents = UiSchema.TaggedEnum({
  RequestedReload: {},
  RequestedTile: { tile: TileSchema },
  Published: { notice: Schema.String },
  CreatedAudience: { notice: Schema.String },
  RequestedConfig: { config: ConfigSchema, notice: Schema.String },
})

class GetSuggestions extends Query.Service<GetSuggestions>()("queries/GetSuggestions", {
  args: { session: Session, source: Schema.String, updatedAt: Schema.Number },
  success: Schema.mutable(Schema.Array(Schema.String)),
  error: RequestError,
  staleTime: "1 minute",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { run } = yield* ConsoleApi
      return ({ session, source }) =>
        run(ResultSchema)(session, {
          op: "preview",
          query: {
            ...baseQuery(),
            chart: "table",
            sql: eventsSQL.replace("FROM events", 'FROM "' + source + '"') + " LIMIT 100",
            name: "suggestions",
            title: "Event names",
          },
          values: {},
        }).pipe(Effect.map((r) => r.rows.map((row) => String(row.label))))
    }),
  )
}
const ConfirmLoad = Command.make(
  "queries/ConfirmLoad",
  { args: { load: Load, visual: Schema.Boolean }, mode: "switch" },
  ({ load, visual }) =>
    Effect.sync(() =>
      window.confirm("Discard edits to this " + (visual ? "insight" : "query") + "?")
        ? EditorMessage.ConfirmedLoad({ load })
        : EditorMessage.CancelledLoad(),
    ),
)

class ExecuteQuery extends Command.Service<ExecuteQuery>()("queries/ExecuteQuery", {
  args: {
    session: Session,
    query: QuerySchema,
    values: ValuesSchema,
    pinned: Schema.UndefinedOr(SavedSchema),
    refresh: Schema.Boolean,
  },
  success: EditorMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { run } = yield* ConsoleApi
      return ({ session, query, values, pinned, refresh }) =>
        run(ResultSchema)(
          session,
          pinned
            ? { op: "run", name: pinned.name, version: pinned.version, values, refresh }
            : {
                op: "preview",
                query: { ...query, title: query.title || "Preview", name: query.name || "preview" },
                values,
              },
        ).pipe(
          Effect.matchCause({
            onSuccess: (result) => EditorMessage.SucceededExecuteQuery({ result }),
            onFailure: (c) => EditorMessage.FailedExecuteQuery({ error: failureMessage(c) }),
          }),
        )
    }),
  )
}
class PublishQuery extends Command.Service<PublishQuery>()("queries/PublishQuery", {
  args: { session: Session, query: QuerySchema, expected: Schema.Number },
  success: EditorMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { run } = yield* ConsoleApi
      return ({ session, query, expected }) =>
        Effect.gen(function* () {
          const { version } = yield* run(SavedVersion)(session, { op: "save", query, expected })
          return EditorMessage.SucceededPublishQuery({
            query: { ...query, version, createdAt: yield* Clock.currentTimeMillis },
          })
        }).pipe(
          Effect.catchCause((c) =>
            Effect.succeed(EditorMessage.FailedPublishQuery({ error: failureMessage(c) })),
          ),
        )
    }),
  )
}
class MapMetric extends Command.Service<MapMetric>()("queries/MapMetric", {
  args: { ...VersionArgs, draft: ConfigSchema },
  success: EditorMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { run } = yield* ConsoleApi
      return ({ session, name, version, draft }) =>
        Effect.gen(function* () {
          const { ref: key, rule } = yield* run(EventMapping)(session, {
            op: "metric",
            name,
            version,
          })
          if (Object.hasOwn(draft.events ?? {}, key))
            return yield* Effect.fail(
              new Error("This key already exists in the event catalog. Review it before mapping."),
            )
          const config = yield* validateInput(() =>
            validateConfig({ ...draft, events: { ...draft.events, [key]: rule } }),
          )
          return EditorMessage.SucceededMapMetric({
            config,
            notice:
              "Added " +
              key +
              " to the draft. Open Event catalog and choose Map events to use it in an experiment.",
          })
        }).pipe(
          Effect.catchCause((c) =>
            Effect.succeed(EditorMessage.FailedMapMetric({ error: failureMessage(c) })),
          ),
        )
    }),
  )
}
const EditorModel = Schema.Struct({
  saved: Schema.UndefinedOr(SavedSchema),
  query: QuerySchema,
  values: ValuesSchema,
  result: Schema.UndefinedOr(ResultSchema),
  edited: Schema.Boolean,
  dialog: Schema.UndefinedOr(Schema.Literals(["endpoint", "freeze"])),
  origin: QuerySchema,
  error: Schema.String,
  pending: Schema.Boolean,
  lastSeed: Schema.Number,
})
function loaded({ initial, saved, entered = {}, revise }: typeof Load.Type) {
  let query = initial
  if (saved && !revise) {
    const { version, createdAt, ...definition } = saved
    query = definition
  }
  return {
    saved,
    query,
    values: entered,
    result: undefined,
    edited: !!revise,
    dialog: undefined,
    origin: initial,
    error: "",
    pending: false,
  }
}
const editedQuery = (query: QuerySpec) => ({ query, edited: true, error: "", result: undefined })
const EditorDef = Html.component({
  name: "QueryEditor",
  props: Schema.Struct({
    ...StudioProps,
    visual: Schema.Boolean,
    active: Schema.Boolean,
    draft: ConfigSchema,
    seed: Schema.optional(Schema.Struct({ id: Schema.Number, value: Seed })),
  }),
  model: EditorModel,
  message: EditorMessage,
  events: EditorEvents,
  queries: {
    suggestions: {
      query: GetSuggestions,
      dropPrevious: true,
      args: ({ props, model }) => {
        if (!props.visual || !props.active) return
        const source = model.query.insight?.source ?? "events"
        const table = props.catalog.tables.find((t) => t.name === source)
        return table?.rows ? { session: props.session, source, updatedAt: table.updatedAt } : undefined
      },
    },
  },
})
const openDraft = (load: typeof Load.Type) =>
  EditorDef.update(($) =>
    $.model.edited ? $.run(ConfirmLoad.make({ load, visual: $.props.visual })) : $.evolve(loaded(load)),
  )
const failed = (error: string) => EditorDef.update(($) => $.evolve({ error, pending: false }))

export const QueryEditor = EditorDef.make({
  init: ({ props }) => ({ ...loaded({ initial: blank(props.visual) }), lastSeed: 0 }),
  subscriptions: ({ props, model }) => {
    const seed = props.seed
    return [
      seed && seed.id !== model.lastSeed && !model.pending
        ? Subscription.make("open-query", seed.id, () =>
            Stream.make(EditorMessage.ReceivedSeed({ seed: seed.value })),
          )
        : false,
    ]
  },
  update: {
    SelectedQuery: ($, { id }) =>
      $.combine(
        openDraft({
          saved: $.props.catalog.queries.find((q) => ref(q) === id),
          initial: blank($.props.visual),
        }),
      ),
    SelectedReport: ($, { spec }) => {
      const saved = $.props.catalog.queries
        .filter((q) => q.name === spec.name && q.engine === "basin")
        .sort((a, b) => b.version - a.version)[0]
      return $.combine(openDraft({ saved, initial: spec, revise: !!saved }))
    },
    ClickedNew: ($) => $.combine(openDraft({ initial: blank($.props.visual) })),
    ClickedReset: ($) => $.evolve(loaded({ saved: $.model.saved, initial: $.model.origin })),
    ReceivedSeed: ($, { seed }) =>
      $.combine(
        ($) => $.evolve({ lastSeed: $.props.seed?.id ?? 0 }),
        openDraft(
          "query" in seed
            ? { saved: seed.query, initial: blank($.props.visual), entered: seed.values }
            : { initial: blank(false, seed) },
        ),
      ),
    ConfirmedLoad: ($, { load }) => $.evolve(loaded(load)),
    CancelledLoad: ($) => $.model,
    UpdatedTitle: ($, { title }) => {
      const { query, saved } = $.model
      const name =
        query.engine !== "basin" && !saved && identifier(query.title) === query.name
          ? identifier(title)
          : query.name
      return $.evolve(editedQuery({ ...query, title, name }))
    },
    UpdatedName: ($, { name }) => $.evolve(editedQuery({ ...$.model.query, name })),
    UpdatedSql: ($, { sql }) => {
      const { insight, ...query } = $.model.query
      const names = parameterNames(sql)
      const params: Params = Object.fromEntries(
        names.map((k) => [k, Object.hasOwn(query.params, k) ? query.params[k] : "text"]),
      )
      const values = Object.fromEntries(Object.entries($.model.values).filter(([k]) => names.includes(k)))
      return $.evolve({ ...editedQuery({ ...query, sql, params }), values })
    },
    UpdatedInsight: ($, { insight }) => {
      const { sql, ...query } = $.model.query
      return $.evolve(
        editedQuery({ ...query, insight, ...(query.insight ? displayChange(query.insight, insight) : {}) }),
      )
    },
    ClickedIceberg: ($) => $.evolve(editedQuery({ ...$.model.query, engine: "iceberg" })),
    SelectedParameterType: ($, { name, type }) => {
      const { query, values } = $.model
      const { [name]: discarded, ...rest } = values
      return $.evolve({
        ...editedQuery({ ...query, params: { ...query.params, [name]: type } }),
        values: rest,
      })
    },
    UpdatedParameters: ($, { values }) => $.evolve({ values, error: "", result: undefined }),
    SelectedFormat: ($, { format }) =>
      $.evolve({ edited: true, error: "", query: { ...$.model.query, format } }),
    SelectedChart: ($, { chart }) =>
      $.evolve({ edited: true, error: "", query: { ...$.model.query, chart } }),
    UpdatedTtl: ($, { ttl }) => $.evolve(editedQuery({ ...$.model.query, ttlSeconds: ttl })),
    SubmittedRun: ($, { refresh }) => {
      const { query, values, edited, saved, pending } = $.model
      return pending
        ? $.model
        : $.evolve({ error: "", result: undefined, pending: true }).run(
            ExecuteQuery.make({
              session: $.props.session,
              query,
              values,
              pinned: edited ? undefined : saved,
              refresh,
            }),
          )
    },
    SubmittedPublish: ($) =>
      $.model.pending
        ? $.model
        : $.evolve({ error: "", pending: true }).run(
            PublishQuery.make({
              session: $.props.session,
              query: $.model.query,
              expected: $.model.saved?.version ?? 0,
            }),
          ),
    SubmittedTile: ($) => {
      if (!$.model.saved || $.model.edited) return $.model
      const { name, version, chart, format } = $.model.saved
      return $.emit(
        EditorEvents.RequestedTile({
          tile: { name, version, chart, ...(format ? { format } : {}), values: $.model.values },
        }),
      )
    },
    ClickedReload: ($) => $.emit(EditorEvents.RequestedReload()),
    ClickedMetric: ($) => {
      if (!$.model.saved || $.model.edited || $.model.pending) return $.model
      const { name, version } = $.model.saved
      return $.evolve({ error: "", pending: true }).run(
        MapMetric.make({ session: $.props.session, name, version, draft: $.props.draft }),
      )
    },
    ClickedEndpoint: ($) => $.evolve({ dialog: "endpoint" }),
    ClickedFreeze: ($) => $.evolve({ dialog: "freeze" }),
    RequestedCloseDialog: ($) => $.evolve({ dialog: undefined }),
    CreatedAudience: ($, { ref }) =>
      $.evolve({ dialog: undefined }).emit(
        EditorEvents.CreatedAudience({
          notice: "Created " + ref + ". Use this reference in flag targeting or experiment eligibility.",
        }),
      ),
    SucceededExecuteQuery: ($, { result }) => $.evolve({ result, pending: false }),
    FailedExecuteQuery: ($, { error }) => $.combine(failed(error)),
    SucceededPublishQuery: ($, { query }) =>
      $.evolve(loaded({ saved: query, initial: blank($.props.visual), entered: $.model.values })).emit(
        EditorEvents.Published({
          notice: "Published " + ref(query) + ". Existing dashboards keep their pinned version.",
        }),
      ),
    FailedPublishQuery: ($, { error }) => $.combine(failed(error)),
    SucceededMapMetric: ($, { config, notice }) =>
      $.evolve({ pending: false }).emit(EditorEvents.RequestedConfig({ config, notice })),
    FailedMapMetric: ($, { error }) => $.combine(failed(error)),
  },
  view: (h, { query, saved, edited, values, result, error, dialog, pending: busy }) => {
    const { session, catalog, visual } = h.props
    const suggestions = AsyncResult.isSuccess(h.queries.suggestions) ? h.queries.suggestions.value : []
    const formId = visual ? "insight-editor" : "query-editor"
    const noun = visual ? "insight" : "query"
    const options = catalog.queries.filter((q) => !!q.insight === visual)
    const approved = query.engine === "basin"
    const schema = query.engine ? (catalog.iceberg ?? []) : catalog.tables
    const disconnected =
      !schema.length && (query.engine === "iceberg" || (approved && !catalog.lakeReports?.length))
    const latest =
      saved &&
      Math.max(saved.version, ...catalog.queries.filter((q) => q.name === saved.name).map((q) => q.version))
    const pinned = saved && !edited ? saved : undefined
    const sources = catalog.tables.filter((t) =>
      ["event", "user_id", "timestamp", "properties"].every((key) => Object.hasOwn(t.columns, key)),
    )
    const selected = saved ? ref(saved) : ""
    return h.div.class("stack").children(
      h.div.class("between studio-wrap").children(
        h.select
          .attr("aria-label", "Saved " + noun)
          .class("studio-picker")
          .disabled(busy)
          .value(selected)
          .on("change", ({ value }) => EditorMessage.SelectedQuery({ id: value }))
          .children(
            h.option
              .attr("value", "")
              .children("New ", noun, !visual && " · " + (saved ? "Iceberg" : engineLabel(query))),
            saved &&
              !options.some((q) => ref(q) === selected) &&
              h.option
                .attr("value", selected)
                .children(saved.title, " · ", selected, !visual && " · " + engineLabel(saved)),
            options.map((q) =>
              h.option
                .attr("value", ref(q))
                .key(ref(q))
                .children(q.title, " · ", ref(q), !visual && " · " + engineLabel(q)),
            ),
          ),
        h.div
          .class("inline studio-wrap")
          .children(
            edited &&
              h.button
                .on("click", EditorMessage.ClickedReset())
                .disabled(busy)
                .children(RotateCcw(h), "Reset"),
            h.button.on("click", EditorMessage.ClickedNew()).disabled(busy).children(Plus(h), "New ", noun),
          ),
      ),
      !visual &&
        !!catalog.lakeReports?.length &&
        h.div.class("inline studio-wrap").children(
          h.strong("Approved Basin reports"),
          catalog.lakeReports.map((spec) =>
            h.button
              .disabled(busy)
              .on("click", EditorMessage.SelectedReport({ spec }))
              .key(spec.name)
              .children(spec.name),
          ),
        ),
      h.div.class("studio-workbench").children(
        h.form
          .attr("id", formId)
          .class("card pad stack")
          .on("submit", ({ fields }) =>
            disconnected
              ? undefined
              : fields.operation === "publish"
                ? EditorMessage.SubmittedPublish()
                : fields.operation === "tile"
                  ? EditorMessage.SubmittedTile()
                  : EditorMessage.SubmittedRun({ refresh: fields.operation === "refresh" }),
          )
          .children(
            h.fieldset
              .disabled(busy)
              .class("stack")
              .children(
                h.div.class("studio-fields").children(
                  h.label(
                    "Title",
                    h.input
                      .value(query.title)
                      .attr("maxlength", "100")
                      .attr("placeholder", visual ? "Active listeners" : "Weekly listeners")
                      .on("input", ({ value }) => EditorMessage.UpdatedTitle({ title: value })),
                  ),
                  h.label(
                    "Query key",
                    h.input
                      .class("mono")
                      .attr("maxlength", "48")
                      .attr("pattern", namePattern)
                      .attr("placeholder", "weekly_listeners")
                      .disabled(!!saved || approved)
                      .value(query.name)
                      .on("input", ({ value }) => EditorMessage.UpdatedName({ name: value })),
                  ),
                ),
                query.insight
                  ? InsightBuilder(h, {
                      insight: query.insight,
                      suggestions,
                      sources: sources.map((t) => t.name),
                      sessionSources: sources
                        .filter((t) => Object.hasOwn(t.columns, "session_id"))
                        .map((t) => t.name),
                      change: (insight) => EditorMessage.UpdatedInsight({ insight }),
                    })
                  : group(
                      h.div
                        .class("sql-engine")
                        .attr("data-engine", query.engine ?? "local")
                        .children(
                          Database(h),
                          h.strong(engineLabel(query)),
                          h.span(
                            disconnected
                              ? "Connection required"
                              : query.engine === "iceberg"
                                ? "Basin SQL"
                                : approved
                                  ? "Iceberg"
                                  : "Local tables only",
                          ),
                          !query.engine &&
                            !!catalog.iceberg?.length &&
                            h.button
                              .attr("type", "button")
                              .on("click", EditorMessage.ClickedIceberg())
                              .children("Use Iceberg"),
                        ),
                      SqlEditor(h, {
                        label: "SQL",
                        readOnly: approved,
                        rows: 9,
                        value: query.sql ?? "",
                        shortcut: true,
                        change: (sql) => EditorMessage.UpdatedSql({ sql }),
                      }),
                      h.small(
                        approved
                          ? "The operator defines this report’s SQL and parameter types. Choose New query to write your own Iceberg SQL."
                          : [
                              "Use one SELECT or WITH statement. Type ",
                              h.code(":name"),
                              " to bind a parameter. For charts, return label and value with an optional series column.",
                            ],
                      ),
                      !approved &&
                        !!schema.length &&
                        h.details.class("studio-schema").children(
                          h.summary(
                            ChevronRight(h),
                            "Browse tables",
                            h.span.class("badge").children(String(schema.length)),
                          ),
                          schema.map((t) =>
                            h.div
                              .key(t.name)
                              .children(
                                h.strong.class("mono").children(t.name),
                                h.div
                                  .class("inline studio-wrap sql-columns")
                                  .children(
                                    Object.entries(t.columns).map(([key, type]) =>
                                      h.span.class("badge mono").key(key).children(key, " · ", type),
                                    ),
                                  ),
                              ),
                          ),
                        ),
                      Object.keys(query.params).length > 0 &&
                        h.div.class("studio-fields").children(
                          Object.entries(query.params).map(([name, type]) =>
                            h.label.key(name).children(
                              "Type of :",
                              name,
                              h.select
                                .value(type)
                                .disabled(approved)
                                .on("change", ({ value }) =>
                                  Schema.is(ParameterType)(value)
                                    ? EditorMessage.SelectedParameterType({ name, type: value })
                                    : undefined,
                                )
                                .children(
                                  h.option.attr("value", "text").children("Text"),
                                  h.option.attr("value", "number").children("Number"),
                                  h.option.attr("value", "boolean").children("Boolean"),
                                ),
                            ),
                          ),
                        ),
                      ParameterValues(h, {
                        params: query.params,
                        values,
                        change: (values) => EditorMessage.UpdatedParameters({ values }),
                      }),
                    ),
                h.div.class("studio-fields").children(
                  FormatType(h, {
                    value: query.format,
                    change: (format) => EditorMessage.SelectedFormat({ format }),
                  }),
                  ChartType(h, {
                    value: query.chart,
                    change: (chart) => EditorMessage.SelectedChart({ chart }),
                  }),
                  h.label(
                    "Cache in seconds",
                    h.input
                      .attr("type", "number")
                      .attr("required", "")
                      .attr("min", "0")
                      .attr("max", "86400")
                      .value(String(Number.isFinite(query.ttlSeconds) ? query.ttlSeconds : ""))
                      .on("input", ({ value }) =>
                        EditorMessage.UpdatedTtl({ ttl: value === "" ? NaN : Number(value) }),
                      ),
                  ),
                ),
                h.div.class("inline studio-wrap").children(
                  h.button
                    .attr("type", "submit")
                    .class("primary")
                    .disabled(disconnected)
                    .children(Play(h), pinned ? "Run query" : "Preview"),
                  pinned
                    ? h.button
                        .attrs({ type: "submit", name: "operation", value: "refresh" })
                        .disabled(disconnected)
                        .children("Run without cache")
                    : h.button
                        .attrs({ type: "submit", name: "operation", value: "publish" })
                        .disabled(
                          disconnected || !query.name || !query.title.trim() || latest !== saved?.version,
                        )

                        .children("Publish v", String((saved?.version ?? 0) + 1)),
                ),
                saved &&
                  latest !== saved.version &&
                  h.small("This version is archived. Open the latest version to publish changes."),
                error && Alert(h, { children: error }),
              ),
          ),
        h.section.class("stack card pad").children(
          h.div
            .class("between")
            .children(
              h.h2("Results"),
              pinned && h.span.class("badge mono").children("v", String(pinned.version)),
            ),
          disconnected
            ? h.div
                .class("sql-connect")
                .attr("role", "status")
                .children(
                  h.h3("Connect Iceberg"),
                  h.p(
                    "Add the warehouse and read token for ",
                    h.strong(session.env),
                    " to the Worker’s",
                    " ",
                    h.code("WAYSTONE_LAKE"),
                    " secret. Deploy the configuration, then refresh Studio.",
                  ),
                  h.small("You can keep editing this draft while you connect."),
                  h.button
                    .class("start")
                    .attr("type", "button")
                    .on("click", EditorMessage.ClickedReload())
                    .children(RotateCcw(h), " Refresh connection"),
                )
            : result
              ? Output(h, {
                  props: { result, mode: query.chart, format: query.format },
                  onEmit: () => undefined,
                })
              : h.div
                  .class("studio-placeholder")
                  .children(
                    visual ? Braces(h) : SquareTerminal(h),
                    h.p(busy ? "Working…" : "Run this " + noun + " to inspect the results."),
                  ),
          pinned &&
            !disconnected &&
            h.div
              .class("inline studio-wrap")
              .children(
                h.button
                  .attrs({ type: "submit", form: formId, name: "operation", value: "tile" })
                  .disabled(busy)
                  .children(CirclePlus(h), "Add to dashboard"),
                h.button
                  .attr("type", "button")
                  .on("click", EditorMessage.ClickedEndpoint())
                  .children(Braces(h), "Endpoint"),
                result?.columns.includes("user_id") &&
                  !result.truncated &&
                  !result.stale &&
                  h.button
                    .disabled(busy)
                    .on("click", EditorMessage.ClickedFreeze())
                    .children(Snowflake(h), "Freeze audience"),
                isEventMetric(pinned.insight) &&
                  h.button
                    .disabled(busy)
                    .on("click", EditorMessage.ClickedMetric())
                    .children(FlaskConical(h), "Use in experiment"),
              ),
          !pinned &&
            !disconnected &&
            result &&
            h.small("Publish a version to add it to a dashboard or call it from an app."),
        ),
      ),
      dialog === "endpoint" &&
        pinned &&
        Endpoint(h, {
          props: { session, query: pinned, values },
          onEmit: () => EditorMessage.RequestedCloseDialog(),
        }),
      dialog === "freeze" &&
        pinned &&
        Freeze(h, {
          props: { session, query: pinned, values },
          onEmit: {
            RequestedClose: () => EditorMessage.RequestedCloseDialog(),
            Created: ({ ref }) => EditorMessage.CreatedAudience({ ref }),
          },
        }),
    )
  },
}).pipe(Component.provide([GetSuggestions.layer, ExecuteQuery.layer, PublishQuery.layer, MapMetric.layer]))
