import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Redacted, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { ConsoleApi, RequestError, Session } from "./api"
import { failureMessage } from "./effects"
import { RefreshCw } from "./icons"
import { Heading, Alert } from "./ui"
import { group } from "./view"

const Delivery = Schema.Struct({
  version: Schema.Int,
  attempt: Schema.Int,
  due: Schema.NullOr(Schema.Number),
  status: Schema.NullOr(Schema.Int),
})
type Delivery = typeof Delivery.Type
const Hooks = Schema.Struct({
  url: Schema.String,
  hosts: Schema.Array(Schema.String),
  deliveries: Schema.Array(Delivery),
})
const SavedHook = Schema.Struct({ url: Schema.String, secret: Schema.optionalKey(Schema.String) })
const Secret = Schema.Redacted(Schema.String, { disallowJsonEncode: true })
const status = (d: Delivery) =>
  d.status === -1
    ? "Cancelled"
    : d.status === null
      ? "Queued"
      : d.status === 0
        ? "Connection failed"
        : "HTTP " + d.status

class GetHooks extends Query.Service<GetHooks>()("integrations/GetHooks", {
  args: { session: Session },
  success: Hooks,
  error: RequestError,
  staleTime: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { read } = yield* ConsoleApi
      return ({ session }) => read(Hooks)(session, "hooks")
    }),
  )
}
const RefreshHooks = Command.make("integrations/RefreshHooks", { args: { session: Session } }, (args) =>
  GetHooks.invalidate(args).pipe(Effect.as(Component.noop)),
)

const IntegrationsMessage = UiSchema.TaggedEnum({
  ClickedRefresh: {},
  UpdatedUrl: { value: Schema.String },
  ClickedHideSecret: {},
  ClickedSave: {},
  ClickedRemove: {},
  ClickedRetry: { version: Schema.Int },
  CancelledSaveHook: {},
  SucceededSaveHook: { secret: Schema.NullOr(Secret) },
  FailedSaveHook: { reason: Schema.String },
  SucceededRetryDelivery: {},
  FailedRetryDelivery: { reason: Schema.String },
})

class SaveHook extends Command.Service<SaveHook>()("integrations/SaveHook", {
  args: { session: Session, url: Schema.String, replacing: Schema.Boolean },
  success: IntegrationsMessage,
  mode: "queue",
  invalidates: ({ session }) => [GetHooks.entry({ session })],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { read } = yield* ConsoleApi
      return ({ session, url, replacing }) =>
        Effect.gen(function* () {
          if (
            replacing &&
            !window.confirm(
              "Changing the webhook cancels pending deliveries and invalidates the old signing secret. Continue?",
            )
          )
            return IntegrationsMessage.CancelledSaveHook()
          const { secret } = yield* read(SavedHook)(session, "hooks", { url })
          return IntegrationsMessage.SucceededSaveHook({ secret: secret ? Redacted.make(secret) : null })
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.succeed(IntegrationsMessage.FailedSaveHook({ reason: failureMessage(cause) })),
          ),
        )
    }),
  )
}

class RetryDelivery extends Command.Service<RetryDelivery>()("integrations/RetryDelivery", {
  args: { session: Session, version: Schema.Int },
  success: IntegrationsMessage,
  mode: "queue",
  invalidates: ({ session }) => [GetHooks.entry({ session })],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { request } = yield* ConsoleApi
      return ({ session, version }) =>
        request(session, "hooks/" + version, { retry: true }).pipe(
          Effect.matchCause({
            onFailure: (cause) => IntegrationsMessage.FailedRetryDelivery({ reason: failureMessage(cause) }),
            onSuccess: () => IntegrationsMessage.SucceededRetryDelivery(),
          }),
        )
    }),
  )
}

export const Integrations = Html.component({
  name: "Integrations",
  props: Schema.Struct({ session: Session }),
  model: Schema.Struct({
    url: Schema.NullOr(Schema.String),
    secret: Schema.NullOr(Secret),
    error: Schema.String,
  }),
  restore: false,
  queries: { hooks: { query: GetHooks, args: ({ props }) => props } },
  message: IntegrationsMessage,
})
  .make({
    init: () => ({ url: null, secret: null, error: "" }),
    update: {
      ClickedRefresh: ($) => $.run(RefreshHooks.make($.props)),
      UpdatedUrl: ($, { value }) => $.evolve({ url: value }),
      ClickedHideSecret: ($) => $.evolve({ secret: null }),
      ClickedSave: ($) => {
        const hooks = $.queries.hooks
        if (!AsyncResult.isSuccess(hooks)) return $.model
        return $.evolve({ error: "" }).run(
          SaveHook.make({
            session: $.props.session,
            url: $.model.url ?? hooks.value.url,
            replacing: !!hooks.value.url,
          }),
        )
      },
      ClickedRemove: ($) =>
        $.evolve({ error: "" }).run(SaveHook.make({ session: $.props.session, url: "", replacing: true })),
      ClickedRetry: ($, { version }) =>
        $.evolve({ error: "" }).run(RetryDelivery.make({ session: $.props.session, version })),
      CancelledSaveHook: ($) => $.model,
      SucceededSaveHook: ($, { secret }) => $.evolve({ url: null, secret }),
      FailedSaveHook: ($, { reason }) => $.evolve({ error: reason }),
      SucceededRetryDelivery: ($) => $.evolve({ error: "" }),
      FailedRetryDelivery: ($, { reason }) => $.evolve({ error: reason }),
    },
    view: (h, { url, secret, error }) => {
      const hooks = h.queries.hooks
      const data = AsyncResult.isSuccess(hooks) ? hooks.value : undefined
      const problem = error || (AsyncResult.isFailure(hooks) ? failureMessage(hooks.cause) : "")
      const busy = h.isRunning(SaveHook) || h.isRunning(RetryDelivery)
      return h.div.class("view-fragment").children(
        Heading(h, {
          title: "Integrations",
          subtitle: "Deliver signed release notifications to your backend.",
          children: h.button
            .on("click", IntegrationsMessage.ClickedRefresh())
            .children(RefreshCw(h), "Refresh"),
        }),
        h.div.class("stack").children(
          problem && Alert(h, { children: problem }),
          secret &&
            h.div
              .class("card pad stack")
              .children(
                h.h3("Save this signing secret now"),
                h.p("It will only be shown once. Store it on the receiving server."),
                h.pre(Redacted.value(secret)),
                h.button
                  .class("start")
                  .on("click", IntegrationsMessage.ClickedHideSecret())
                  .children("Hide secret"),
              ),
          data &&
            group(
              h.section.class("card pad stack").children(
                h.div
                  .class("between")
                  .children(
                    h.h2("Release webhook"),
                    h.span.class("badge").children(data.url ? "Configured" : "Off"),
                  ),
                h.p(
                  "Send a signed POST after each publication. The message includes the environment, version and publication time. Rules, values and credentials stay private.",
                ),
                h.label(
                  "Endpoint URL",
                  h.input
                    .attr("type", "url")
                    .attr("placeholder", "https://hooks.example.com/releases")
                    .disabled(busy)
                    .value(url ?? data.url)
                    .on("input", ({ value }) => IntegrationsMessage.UpdatedUrl({ value })),
                ),
                h.small(
                  data.hosts.length
                    ? "Allowed hosts include " + data.hosts.join(", ")
                    : "Set WEBHOOK_HOSTS to the allowed HTTPS hostnames in your Alchemy deployment to enable delivery.",
                ),
                h.div.class("inline").children(
                  h.button
                    .class("primary")
                    .disabled(busy || !data.hosts.length || !(url ?? data.url))
                    .on("click", IntegrationsMessage.ClickedSave())
                    .children(data.url ? "Save and rotate secret" : "Create webhook"),
                  data.url &&
                    h.button
                      .disabled(busy)
                      .on("click", IntegrationsMessage.ClickedRemove())
                      .children("Remove webhook"),
                ),
                h.details(
                  h.summary("Verify incoming requests"),
                  h.p(
                    "Compute HMAC-SHA256 over the Flagstone-Timestamp header, a dot and the exact request body with the signing secret. Compare the lowercase hex digest with Flagstone-Signature after removing its v1= prefix. Check timestamp freshness and deduplicate by Flagstone-Id.",
                  ),
                ),
              ),
              h.section.class("card pad stack").children(
                h.h2("Recent deliveries"),
                !data.deliveries.length
                  ? h.p(
                      "Publish after configuring the endpoint to see deliveries. The production Worker processes the queue every minute.",
                    )
                  : h.div.class("table-wrap").children(
                      h.table(
                        h.thead(
                          h.tr(h.th("Release"), h.th("Status"), h.th("Attempts"), h.th("Next attempt")),
                        ),
                        h.tbody(
                          data.deliveries.map((d) =>
                            h.tr.key(String(d.version)).children(
                              h.td("v", String(d.version)),
                              h.td(status(d)),
                              h.td(String(d.attempt)),
                              h.td(
                                d.due
                                  ? new Date(d.due * 1000).toLocaleString()
                                  : d.attempt >= 6 && d.status !== -1 && (!d.status || d.status >= 300)
                                    ? h.button
                                        .disabled(busy)
                                        .on("click", IntegrationsMessage.ClickedRetry({ version: d.version }))
                                        .children("Retry")
                                    : "—",
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
              ),
            ),
          h.section.class("card pad stack").children(
            h.h2("Application SDKs"),
            h.p(
              "Use the server key for Effect, Node.js and .NET applications. Give browsers a scoped session issued by your server.",
            ),
            h.pre(`@waystone/server/effect
@waystone/server/openfeature
@waystone/browser
@waystone/browser/openfeature
Waystone.Server (.NET)`),
          ),
        ),
      )
    },
  })
  .pipe(Component.provide([GetHooks.layer, SaveHook.layer, RetryDelivery.layer]))
