import { Command, UiSchema } from "@effect/ui"
import { BrowserHost, Html } from "@effect/ui/html"
import { Effect, Redacted, Schema } from "effect"
import type { Result } from "../core/studio"
import { request, requestEffect } from "./api"
import { BoardGrid } from "./dashboard-grid"
import { start, viewChild } from "./screen"
import type { Board } from "./studio-ui"
import { Alert, Brand } from "./ui"
import "@fontsource-variable/dm-sans"
import "@fontsource/instrument-serif/latin-400-italic.css"
import "@fontsource/ibm-plex-mono/latin-500.css"
import "./styles.css"
import "./studio.css"
import "./dashboard-layout.css"
import "./shared.css"

// The bearer token stays out of the component tree and command arguments.
const session = {
  env: new URLSearchParams(location.search).get("env") ?? "",
  token: location.hash.match(/^#share\/([a-f0-9]{64})$/)?.[1] ?? "",
}
const validLink = !!session.token && /^[a-z][a-z0-9-]{0,47}$/.test(session.env)
const Credential = Schema.Redacted(Schema.String, { disallowJsonEncode: true })
const Dashboard = Schema.declare<Board>(
  (value): value is Board =>
    !!value &&
    typeof value === "object" &&
    "title" in value &&
    typeof value.title === "string" &&
    "tiles" in value &&
    Array.isArray(value.tiles),
)
const granted = { board: Dashboard, credential: Credential }
const Model = UiSchema.TaggedEnum({
  Opening: {},
  Locked: { retry: Schema.Boolean },
  Open: granted,
  Failed: { message: Schema.String },
})
const Message = UiSchema.TaggedEnum({
  SubmittedPassword: { credential: Credential },
  SucceededOpen: granted,
  RequiredPassword: { retry: Schema.Boolean },
  FailedOpen: { message: Schema.String },
})

const OpenDashboard = Command.make(
  "Shared/OpenDashboard",
  { args: { credential: Credential }, mode: "switch" },
  ({ credential }) =>
    requestEffect<unknown>(session, "shared", { password: Redacted.value(credential) }, "POST").pipe(
      Effect.filterOrFail(Schema.is(Dashboard), () => new Error("Report unavailable")),
      Effect.tap((board) =>
        Effect.sync(() => {
          document.title = board.title + " · Waystone"
        }),
      ),
      Effect.match({
        onSuccess: (board) => Message.SucceededOpen({ board, credential }),
        onFailure: ({ message }) =>
          message === "Password required"
            ? Message.RequiredPassword({ retry: Redacted.value(credential) !== "" })
            : Message.FailedOpen({ message }),
      }),
    ),
)

const Shared = Html.component({
  name: "SharedDashboard",
  model: Model,
  message: Message,
  restore: false,
}).make({
  init: ($) =>
    validLink
      ? $.set(Model.Opening()).run(OpenDashboard.make({ credential: Redacted.make("") }))
      : Model.Failed({ message: "Link unavailable" }),
  update: {
    SubmittedPassword: ($, { credential }) =>
      $.model._tag === "Locked" ? $.set(Model.Opening()).run(OpenDashboard.make({ credential })) : $.model,
    RequiredPassword: (_, { retry }) => Model.Locked({ retry }),
    SucceededOpen: (_, { board, credential }) => Model.Open({ board, credential }),
    FailedOpen: (_, { message }) => Model.Failed({ message }),
  },
  view: (h, model) =>
    h.main.class("studio shared-report stack").children(
      viewChild(h, "brand", <Brand />),
      Model.match(model, {
        Opening: () => h.p.attr("role", "status").children("Opening dashboard…"),
        Failed: ({ message }) => viewChild(h, "error", <Alert>{message}</Alert>),
        Locked: ({ retry }) =>
          h.form
            .class("stack card pad")
            .attr("method", "post")
            .on("submit", ({ fields }) =>
              Message.SubmittedPassword({ credential: Redacted.make(fields.password) }),
            )
            .children(
              h.h1("Private dashboard"),
              retry && viewChild(h, "retry", <Alert>Check the password and try again.</Alert>),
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
          viewChild(
            h,
            "dashboard",
            <BoardGrid
              board={board}
              load={(index, signal) =>
                request<Result>(
                  session,
                  "shared",
                  { password: Redacted.value(credential), index },
                  signal,
                  "POST",
                )
              }
            />,
          ),
        ],
      }),
    ),
})

start(BrowserHost.mount(Shared, {}, document.getElementById("root")!, { head: false }))
