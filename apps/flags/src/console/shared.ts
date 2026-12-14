import { Command, Component, Head, UiSchema } from "@effect/ui"
import { BrowserHost, Html } from "@effect/ui/html"
import { Effect, Layer, Redacted, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { ConsoleApi, Session } from "./api"
import { BoardGrid } from "./dashboard-grid"
import { failureMessage, start } from "./effects"
import { BoardSchema } from "./studio-ui"
import { Alert, Brand } from "./ui"
import "@fontsource-variable/dm-sans"
import "@fontsource/instrument-serif/latin-400-italic.css"
import "@fontsource/ibm-plex-mono/latin-500.css"
import "./styles.css"
import "./studio.css"
import "./dashboard-layout.css"
import "./shared.css"

// The bearer token stays out of the component tree and command arguments.
const session: Session = { env: new URLSearchParams(location.search).get("env") ?? "", scope: "shared" }
const token = Redacted.make(location.hash.match(/^#share\/([a-f0-9]{64})$/)?.[1] ?? "")
const validLink = !!Redacted.value(token) && /^[a-z][a-z0-9-]{0,47}$/.test(session.env)
const Credential = Schema.Redacted(Schema.String, { disallowJsonEncode: true })
const granted = { board: BoardSchema, credential: Credential }
const SharedDashboardModel = UiSchema.TaggedEnum({
  Opening: {},
  Locked: { retry: Schema.Boolean },
  Open: granted,
  Failed: { message: Schema.String },
})
const SharedDashboardMessage = UiSchema.TaggedEnum({
  SubmittedPassword: { credential: Credential },
  SucceededOpen: granted,
  RequiredPassword: { retry: Schema.Boolean },
  FailedOpen: { message: Schema.String },
})

class OpenDashboard extends Command.Service<OpenDashboard>()("shared/OpenDashboard", {
  args: { credential: Credential },
  mode: "switch",
  success: SharedDashboardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { request } = yield* ConsoleApi
      return ({ credential }) =>
        request<unknown>(session, "shared", { password: Redacted.value(credential) }, "POST").pipe(
          Effect.filterOrFail(Schema.is(BoardSchema), () => new Error("Report unavailable")),
          Effect.matchCause({
            onSuccess: (board) => SharedDashboardMessage.SucceededOpen({ board, credential }),
            onFailure: (cause) => {
              const message = failureMessage(cause)
              return message === "Password required"
                ? SharedDashboardMessage.RequiredPassword({ retry: Redacted.value(credential) !== "" })
                : SharedDashboardMessage.FailedOpen({ message })
            },
          }),
        )
    }),
  )
}
const Shared = Html.component({
  name: "SharedDashboard",
  model: SharedDashboardModel,
  message: SharedDashboardMessage,
  restore: false,
})
  .make({
    init: ($) =>
      validLink
        ? $.set(SharedDashboardModel.Opening()).run(OpenDashboard.make({ credential: Redacted.make("") }))
        : SharedDashboardModel.Failed({ message: "Link unavailable" }),
    update: {
      SubmittedPassword: ($, { credential }) =>
        $.model._tag === "Locked"
          ? $.set(SharedDashboardModel.Opening()).run(OpenDashboard.make({ credential }))
          : $.model,
      RequiredPassword: (_, { retry }) => SharedDashboardModel.Locked({ retry }),
      SucceededOpen: (_, { board, credential }) => SharedDashboardModel.Open({ board, credential }),
      FailedOpen: (_, { message }) => SharedDashboardModel.Failed({ message }),
    },
    head: ({ model }) => [
      Head.title(model._tag === "Open" ? model.board.title + " · Waystone" : "Shared dashboard · Waystone"),
    ],
    view: (h, model) =>
      h.main.class("studio shared-report stack").children(
        Brand(h),
        SharedDashboardModel.match(model, {
          Opening: () => h.p.attr("role", "status").children("Opening dashboard…"),
          Failed: ({ message }) => Alert(h, { children: message }),
          Locked: ({ retry }) =>
            h.form
              .class("stack card pad")
              .attr("method", "post")
              .on("submit", ({ fields }) =>
                SharedDashboardMessage.SubmittedPassword({ credential: Redacted.make(fields.password) }),
              )
              .children(
                h.h1("Private dashboard"),
                retry && Alert(h, { children: "Check the password and try again." }),
                h.label(
                  "Dashboard password",
                  h.input.attrs({
                    type: "password",
                    name: "password",
                    required: "",
                    autocomplete: "current-password",
                  }),
                ),
                h.button.attr("type", "submit").class("primary").children("Open dashboard"),
              ),
          Open: ({ board, credential }) => [
            h.header(h.h1(board.title), board.description && h.p(board.description)),
            BoardGrid(h, {
              props: { session, board, credential, input: {}, revision: 0 },
              onEmit: () => undefined,
            }),
          ],
        }),
      ),
  })
  .pipe(Component.provide(OpenDashboard.layer), Component.provide(ConsoleApi.layer(token)))
start(
  BrowserHost.mount(Shared, {}, document.getElementById("root")!).pipe(Layer.provide(FetchHttpClient.layer)),
)
