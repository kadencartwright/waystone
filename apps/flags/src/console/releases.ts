import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Result, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { failureMessage } from "./effects"
import { group, type UI } from "./view"
import {
  ArrowRight,
  BookOpen,
  ChevronRight,
  FileCode2,
  History as HistoryIcon,
  RotateCcw,
  Upload,
} from "./icons"
import { validateConfig } from "../core/engine.js"
import type { Config, Flag } from "../core/types.js"
import { ConfigSchema, ConsoleApi, RequestError, Session, Snapshot } from "./api"
import { Alert, Heading, Modal, ResourceState, errorText, pretty } from "./ui"

function entries(config: Config) {
  const items = new Map<string, unknown>()
  for (const f of config.flags) items.set(`Flag / ${f.key}`, f)
  for (const [key, value] of Object.entries(config.segments)) items.set(`Segment / ${key}`, value)
  for (const [key, value] of Object.entries(config.events ?? {})) items.set(`Event / ${key}`, value)
  if (config.analytics) items.set("Evaluation analytics", config.analytics)
  return items
}

export function diff(before: Config, after: Config) {
  const old = entries(before)
  const current = entries(after)
  return Array.from(new Set([...old.keys(), ...current.keys()]))
    .filter((key) => JSON.stringify(old.get(key)) !== JSON.stringify(current.get(key)))
    .map((key) => ({
      key,
      before: old.get(key),
      after: current.get(key),
      status: !old.has(key) ? "Added" : !current.has(key) ? "Removed" : "Modified",
    }))
}

export function Changes<M>(h: UI<M>, { changes }: { changes: ReturnType<typeof diff> }) {
  if (!changes.length) return h.p("Identical to the open version.")
  return group(
    changes.some((item) => item.key.startsWith("Flag / ") && (item.after as Flag | undefined)?.browser) &&
      Alert(h, {
        children:
          "Browser access is enabled for one or more changed flags. Their values may be public. Remove any sensitive data before publishing.",
      }),
    h.div.class("card").children(
      changes.map((change) =>
        h.details.key(change.key).children(
          h.summary(
            ChevronRight(h),
            h.span(change.key),
            h.span.class(`badge ${change.status}`).children(change.status),
          ),
          h.div.class("columns pad").children(
            [
              ["Current", change.before],
              ["Proposed", change.after],
            ].map(([label, value]) =>
              h.div.key(String(label)).children(h.small(String(label)), h.pre(pretty(value) ?? "—")),
            ),
          ),
        ),
      ),
    ),
  )
}

export const ReviewMessage = UiSchema.TaggedEnum({
  RequestedClose: {},
  SubmittedRelease: { message: Schema.String },
  SucceededSaveRelease: { snapshot: Schema.NullOr(Snapshot) },
  FailedSaveRelease: { reason: Schema.String },
})
export const ReviewEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
  Published: { snapshot: Snapshot },
  Submitted: {},
})

export class SaveRelease extends Command.Service<SaveRelease>()("releases/SaveRelease", {
  args: {
    session: Session,
    version: Schema.Int,
    config: ConfigSchema,
    message: Schema.String,
    requestApproval: Schema.Boolean,
  },
  success: ReviewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { request } = yield* ConsoleApi
      return ({ session, requestApproval, ...proposal }) =>
        Effect.gen(function* () {
          if (requestApproval) {
            yield* request(session, "reviews", proposal)
            return ReviewMessage.SucceededSaveRelease({ snapshot: null })
          }
          const snapshot = yield* request<Snapshot>(session, "config", proposal)
          return ReviewMessage.SucceededSaveRelease({ snapshot })
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.succeed(ReviewMessage.FailedSaveRelease({ reason: failureMessage(cause) })),
          ),
        )
    }),
  )
}

export const Review = Html.component({
  name: "Review",
  props: Schema.Struct({
    session: Session,
    current: Snapshot,
    draft: ConfigSchema,
    requestApproval: Schema.Boolean,
  }),
  model: Schema.Struct({ saving: Schema.Boolean, error: Schema.String }),
  message: ReviewMessage,
  events: ReviewEvents,
})
  .make({
    init: () => ({ saving: false, error: "" }),
    update: {
      RequestedClose: ($) => ($.model.saving ? $.model : $.emit(ReviewEvents.RequestedClose())),
      SubmittedRelease: ($, { message }) => {
        if ($.model.saving) return $.model
        if (!message.trim()) return $.evolve({ error: "Describe the change before publishing." })
        const { session, current, draft, requestApproval } = $.props
        return $.evolve({ saving: true, error: "" }).run(
          SaveRelease.make({
            session,
            version: current.version,
            config: draft,
            requestApproval,
            message: message.trim(),
          }),
        )
      },
      SucceededSaveRelease: ($, { snapshot }) =>
        $.evolve({ saving: false }).emit(
          snapshot ? ReviewEvents.Published({ snapshot }) : ReviewEvents.Submitted(),
        ),
      FailedSaveRelease: ($, { reason }) => $.evolve({ saving: false, error: reason }),
    },
    view: (h, { saving: busy, error }) => {
      const { session, current, draft, requestApproval } = h.props
      const changes = diff(current.config, draft)
      const close = ReviewMessage.RequestedClose()
      return Modal(h, {
        title: "Review changes",
        label: `${session.env} · v${current.version}`,
        wide: true,
        close,
        children: h.form
          .on("submit", ({ fields }) => ReviewMessage.SubmittedRelease({ message: fields.message ?? "" }))
          .children(
            h.div
              .class("modal-body stack")
              .children(
                h.p(
                  "Expand a change to compare it with version ",
                  String(current.version),
                  ".",
                  " ",
                  requestApproval
                    ? "Submission queues this draft for another team member. The published configuration stays active until approval."
                    : "Publishing updates all flags and segments together.",
                ),
                Changes(h, { changes }),
                h.label(
                  "Release message",
                  h.input
                    .attr("name", "message")
                    .attr("required", "")
                    .attr("maxlength", "256")
                    .attr("placeholder", "What changed and why?"),
                ),
                error && Alert(h, { children: error }),
              ),
            h.footer(
              h.button.attr("type", "button").disabled(busy).on("click", close).children("Cancel"),
              h.button
                .class("primary")
                .disabled(busy)
                .children(
                  Upload(h),
                  busy ? "Saving…" : requestApproval ? "Submit for approval" : `Publish to ${session.env}`,
                ),
            ),
          ),
      })
    },
  })
  .pipe(Component.provide([SaveRelease.layer]))

const ConfigEditorMessage = UiSchema.TaggedEnum({
  RequestedClose: {},
  ClickedEdit: {},
  UpdatedInput: { value: Schema.String },
  ClickedSave: {},
})
const ConfigEditorEvents = UiSchema.TaggedEnum({
  RequestedClose: {},
  RequestedEdit: {},
  Saved: { config: ConfigSchema },
})

export const ConfigEditor = Html.component({
  name: "ConfigEditor",
  props: Schema.Struct({ config: ConfigSchema, editing: Schema.Boolean, editable: Schema.Boolean }),
  model: Schema.Struct({ input: Schema.String, error: Schema.String }),
  message: ConfigEditorMessage,
  events: ConfigEditorEvents,
}).make({
  init: ({ props }) => ({ input: props.editing ? pretty(props.config) : "", error: "" }),
  update: {
    RequestedClose: ($) => $.emit(ConfigEditorEvents.RequestedClose()),
    ClickedEdit: ($) => $.emit(ConfigEditorEvents.RequestedEdit()),
    UpdatedInput: ($, { value }) => $.evolve({ input: value, error: "" }),
    ClickedSave: ($) => {
      const parsed = Result.try({ try: () => validateConfig(JSON.parse($.model.input)), catch: errorText })
      return Result.isSuccess(parsed)
        ? $.emit(ConfigEditorEvents.Saved({ config: parsed.success }))
        : $.evolve({ error: parsed.failure })
    },
  },
  view: (h, { input, error }) => {
    const { config, editing, editable } = h.props
    const close = ConfigEditorMessage.RequestedClose()
    if (editing)
      return Modal(h, {
        title: "Edit configuration",
        label: "JSON",
        wide: true,
        close,
        children: group(
          h.div.class("modal-body stack").children(
            h.p(
              "Set segments, prerequisites, rules and payloads in one draft. Weights and rollout percentages use basis points, with 10,000 equal to 100%.",
            ),
            h.textarea
              .value(input)
              .on("input", ({ value }) => ConfigEditorMessage.UpdatedInput({ value }))
              .attr("aria-label", "Configuration JSON")
              .attr("spellcheck", "false")
              .attr("rows", "22"),
            error && Alert(h, { children: error }),
          ),
          h.footer(
            h.button.on("click", close).children("Cancel"),
            h.button.class("primary").on("click", ConfigEditorMessage.ClickedSave()).children("Save draft"),
          ),
        ),
      })
    return h.div.class("view-fragment").children(
      Heading(h, {
        title: "Configuration",
        subtitle: "Manage reusable segments and the complete flag definition.",
        children:
          editable &&
          h.button
            .on("click", ConfigEditorMessage.ClickedEdit())
            .class("primary")
            .children(FileCode2(h), "Edit JSON"),
      }),
      h.div
        .class("stack")
        .children(
          h.div
            .class("card")
            .children(
              h.div
                .class("pad inline")
                .children(
                  BookOpen(h),
                  h.h3("Segments"),
                  h.span.class("badge").children(String(Object.keys(config.segments).length)),
                ),
              Object.keys(config.segments).length
                ? Object.entries(config.segments).map(([key, val]) =>
                    h.details.key(key).children(h.summary(ChevronRight(h), h.code(key)), h.pre(pretty(val))),
                  )
                : h.p
                    .class("pad")
                    .children(
                      "Add a named condition under ",
                      h.code("segments"),
                      " in the JSON editor to reuse it in targeting.",
                    ),
            ),
          h.div
            .class("card")
            .children(
              h.div.class("pad inline").children(FileCode2(h), h.h3("Workspace JSON")),
              h.pre(pretty(config)),
            ),
        ),
    )
  },
})

const HistoryPage = Schema.Struct({
  history: Schema.Array(
    Schema.Struct({
      version: Schema.Int,
      message: Schema.String,
      createdAt: Schema.String,
      publisher: Schema.optional(Schema.NullOr(Schema.String)),
      author: Schema.optional(Schema.NullOr(Schema.String)),
    }),
  ),
})
class GetHistory extends Query.Service<GetHistory>()("releases/GetHistory", {
  args: { session: Session },
  success: HistoryPage,
  error: RequestError,
  staleTime: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { request } = yield* ConsoleApi
      return ({ session }) => request<typeof HistoryPage.Type>(session, "history")
    }),
  )
}
class GetRelease extends Query.Service<GetRelease>()("releases/GetRelease", {
  args: { session: Session, version: Schema.Int },
  success: Snapshot,
  error: RequestError,
  staleTime: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { request } = yield* ConsoleApi
      return ({ session, version }) => request<Snapshot>(session, "history/" + version)
    }),
  )
}

const RefreshHistory = Command.make("releases/RefreshHistory", { args: { session: Session } }, (args) =>
  GetHistory.invalidate(args).pipe(Effect.as(Component.noop)),
)
const RefreshRelease = Command.make(
  "releases/RefreshRelease",
  { args: { session: Session, version: Schema.Int } },
  (args) => GetRelease.invalidate(args).pipe(Effect.as(Component.noop)),
)

const HistoryMessage = UiSchema.TaggedEnum({
  ClickedRetryHistory: {},
  ClickedRetryRelease: {},
  ClickedVersion: { version: Schema.Int },
  RequestedClose: {},
  ClickedRestore: {},
})
const HistoryEvents = UiSchema.TaggedEnum({ RequestedRestore: { config: ConfigSchema } })

export const History = Html.component({
  name: "History",
  props: Schema.Struct({ session: Session, current: Snapshot, restore: Schema.Boolean }),
  model: Schema.Struct({ version: Schema.NullOr(Schema.Int) }),
  message: HistoryMessage,
  events: HistoryEvents,
  queries: {
    page: { query: GetHistory, args: ({ props }) => ({ session: props.session }) },
    release: {
      query: GetRelease,
      args: ({ model, props }) =>
        model.version === null ? undefined : { session: props.session, version: model.version },
      dropPrevious: true,
    },
  },
})
  .make({
    init: () => ({ version: null }),
    update: {
      ClickedRetryHistory: ($) => $.run(RefreshHistory.make({ session: $.props.session })),
      ClickedRetryRelease: ($) =>
        $.model.version === null
          ? $.model
          : $.run(RefreshRelease.make({ session: $.props.session, version: $.model.version })),
      ClickedVersion: ($, { version }) => $.evolve({ version }),
      RequestedClose: ($) => $.evolve({ version: null }),
      ClickedRestore: ($) => {
        const release = $.queries.release
        return $.props.restore && AsyncResult.isSuccess(release) && release.value.version === $.model.version
          ? $.emit(HistoryEvents.RequestedRestore({ config: release.value.config }))
          : $.model
      },
    },
    view: (h, { version }) => {
      const { current, restore } = h.props
      const { page, release } = h.queries
      const snapshot = AsyncResult.isSuccess(release) ? release.value : undefined
      const changes = snapshot ? diff(current.config, snapshot.config) : []
      const close = HistoryMessage.RequestedClose()
      return h.div.class("view-fragment").children(
        Heading(h, {
          title: "History",
          subtitle: "Inspect past releases or restore a previous configuration.",
        }),
        !AsyncResult.isSuccess(page)
          ? ResourceState(h, {
              retry: HistoryMessage.ClickedRetryHistory(),
              error: AsyncResult.isFailure(page) ? failureMessage(page.cause) : undefined,
            })
          : page.value.history.length
            ? h.div.class("card").children(
                page.value.history.map((v) =>
                  h.button
                    .class("list-item")
                    .on("click", HistoryMessage.ClickedVersion({ version: v.version }))
                    .key(String(v.version))
                    .children(
                      h.span.class("badge mono").children("v", String(v.version)),
                      h.span
                        .class("grow")
                        .children(
                          h.strong(v.message),
                          h.small(
                            new Date(v.createdAt).toLocaleString(),
                            v.author && ` · Proposed by ${v.author}`,
                            v.publisher && ` · Published by ${v.publisher}`,
                          ),
                        ),
                      v.version === current.version && h.span.class("badge Added").children("Open"),
                      ArrowRight(h),
                    ),
                ),
              )
            : h.div
                .class("card empty")
                .children(
                  HistoryIcon(h),
                  h.h2("No releases yet"),
                  h.p("Published changes will appear here."),
                ),
        version !== null &&
          Modal(h, {
            label: "Release history",
            title: `Version ${version}`,
            wide: true,
            close,
            children: group(
              h.div.class("modal-body stack").children(
                snapshot
                  ? group(
                      h.p(
                        "Compare the open version (v",
                        String(current.version),
                        ") with v",
                        String(version),
                        ". Restoring only creates a draft.",
                      ),
                      Changes(h, { changes }),
                      h.details(
                        h.summary(ChevronRight(h), "View full configuration"),
                        h.pre(pretty(snapshot.config)),
                      ),
                    )
                  : ResourceState(h, {
                      retry: HistoryMessage.ClickedRetryRelease(),
                      error: AsyncResult.isFailure(release) ? failureMessage(release.cause) : undefined,
                    }),
              ),
              h.footer(
                h.button.on("click", close).children("Close"),
                restore &&
                  h.button
                    .class("primary")
                    .disabled(!changes.length)
                    .on("click", HistoryMessage.ClickedRestore())
                    .children(RotateCcw(h), "Restore as draft"),
              ),
            ),
          }),
      )
    },
  })
  .pipe(Component.provide([GetHistory.layer, GetRelease.layer]))
