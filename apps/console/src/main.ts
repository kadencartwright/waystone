import { group, type UI } from "./view"
import { Command, Component, Query, Subscription, UiSchema } from "@effect/ui"
import { BrowserHost, Html } from "@effect/ui/html"
import { Effect, Layer, Option, Redacted, Schema, Stream } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { AsyncResult } from "effect/reactivity"
import { copyText, failureMessage, start } from "./effects"
import {
  ArrowRight,
  Workflow,
  Users,
  ChartNoAxesColumn,
  PanelsTopLeft,
  Plug,
  ShieldCheck,
  Braces,
  Check,
  ChevronDown,
  Copy,
  Eye,
  EyeOff,
  Flag,
  FlaskConical,
  Globe2,
  History as HistoryIcon,
  KeyRound,
  LockKeyhole,
  LogOut,
  Play,
  RotateCcw,
  TableProperties,
  Upload,
} from "./icons"
import { sampleConfig } from "@waystone/core/sample"

import {
  transport,
  ConsoleApi,
  ConfigSchema,
  FlagSchema,
  Access,
  Snapshot,
  Session,
  RequestError,
} from "./api"
import { Alert, Brand, Modal, ResourceState } from "./ui"
import { newFlag, diff } from "./draft"
import { Flags } from "./flags"
import { VariableCatalog, multivariateTemplate } from "./catalog"
import "@fontsource-variable/dm-sans"
import "@fontsource/instrument-serif/latin-400-italic.css"
import "@fontsource/ibm-plex-mono/latin-500.css"
import "./styles.css"

const FlagEditor = Component.lazy("FlagEditor", () => import("./editor").then((m) => m.FlagEditor))
const Simulator = Component.lazy("Simulator", () => import("./simulator").then((m) => m.Simulator))
const ConfigEditor = Component.lazy("ConfigEditor", () => import("./releases").then((m) => m.ConfigEditor))
const History = Component.lazy("History", () => import("./releases").then((m) => m.History))
const Review = Component.lazy("Review", () => import("./releases").then((m) => m.Review))
const Experiments = Component.lazy("Experiments", () => import("./experiments").then((m) => m.Experiments))
const Governance = Component.lazy("Governance", () => import("./governance").then((m) => m.Governance))
const Analytics = Component.lazy("Analytics", () => import("./analytics").then((m) => m.Analytics))
const Audiences = Component.lazy("Audiences", () => import("./audiences").then((m) => m.Audiences))
const Events = Component.lazy("Events", () => import("./events").then((m) => m.Events))
const Integrations = Component.lazy("Integrations", () =>
  import("./integrations").then((m) => m.Integrations),
)
const Studio = Component.lazy("Studio", () => import("./studio").then((m) => m.Studio))

const storageKey = "waystone-session"
const requestedEnvironment = new URLSearchParams(location.search).get("env") ?? ""
const environmentPattern = "[a-z][a-z0-9\\-]{0,47}"
const navigation = [
  ["Feature flags", Flag, "Flags"],
  ["Variables", TableProperties, "Variables"],
  ["Experiments", FlaskConical, "Experiments"],
  ["Event catalog", Workflow, "Events"],
  ["Audiences", Users, "People"],
  ["Simulator", Play, "Simulate"],
  ["Analytics", ChartNoAxesColumn, "Analytics"],
  ["Studio", PanelsTopLeft, "Studio"],
  ["Configuration", Braces, "Config"],
  ["History", HistoryIcon, "History"],
  ["Governance", ShieldCheck, "Reviews"],
  ["Integrations", Plug, "Connect"],
] as const
const Page = Schema.Literals(navigation.map(([name]) => name))
const Credential = Schema.Redacted(Schema.String, { disallowJsonEncode: true })
const Connection = Schema.Struct({
  session: Session,
  credential: Credential,
  snapshot: Snapshot,
  access: Access,
})
const validEnvironment = new RegExp("^" + environmentPattern + "$")
const decodeSession = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      env: Schema.String.check(Schema.isPattern(validEnvironment)),
      token: Schema.NonEmptyString,
    }),
  ),
)

// Create a new query identity for each sign-in and environment switch.
// The platform client and the credential live outside query arguments.
const openEnvironment = (client: HttpClient.HttpClient, env: string, credential: Redacted.Redacted<string>) =>
  Effect.gen(function* () {
    const { read } = transport(client, credential, location.origin)
    const session = { env, scope: crypto.randomUUID() }
    const { snapshot, access } = yield* Effect.all(
      {
        snapshot: read(Snapshot)(session, "config"),
        access: read(Access)(session, "session"),
      },
      { concurrency: "unbounded" },
    )
    yield* Effect.try({
      try: () =>
        sessionStorage.setItem(storageKey, JSON.stringify({ env, token: Redacted.value(credential) })),
      catch: () => new Error("Unable to save a session in this tab."),
    })
    return { session, credential, snapshot, access }
  })

function EnvironmentInput<M>(h: UI<M>, { initial }: { initial: string }) {
  return h.label(
    "Environment",
    h.input
      .attr("required", "")
      .attr("name", "environment")
      .attr("autocomplete", "off")
      .attr("spellcheck", "false")
      .attr("pattern", environmentPattern)
      .attr("title", "Start with a lowercase letter. Use up to 48 lowercase letters, digits or hyphens.")
      .prop("defaultValue", initial),
  )
}

// The browser owns both input values. Only the submitted token enters the
// message stream, and both it and the resulting connection are redacted.
const Credentials = Schema.Struct({
  env: Schema.String,
  token: Schema.Redacted(Schema.String, { disallowJsonEncode: true }),
})
const SignInModel = UiSchema.TaggedEnum({ Connecting: {}, Ready: { error: Schema.String } })
const SignInMessage = UiSchema.TaggedEnum({
  SubmittedCredentials: { credentials: Credentials },
  NoSavedSession: {},
  SucceededSignIn: { connection: Connection },
  FailedSignIn: { error: Schema.String },
})
const SignInEvent = UiSchema.TaggedEnum({ SignedIn: { connection: Connection } })

const savedSession = Effect.try({
  try: () => {
    const stored = sessionStorage.getItem(storageKey)
    if (stored === null) return
    const session = Option.getOrUndefined(decodeSession(stored))
    if (!session) sessionStorage.removeItem(storageKey)
    return session
  },
  catch: () => new Error("Unable to read this tab’s session."),
})
const forgetSession = Effect.try({
  try: () => sessionStorage.removeItem(storageKey),
  catch: () => new Error("Unable to clear this tab’s session."),
})
class Authenticate extends Command.Service<Authenticate>()("SignIn/Authenticate", {
  args: { credentials: Schema.NullOr(Credentials) },
  success: SignInMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      return ({ credentials }) =>
        Effect.gen(function* () {
          const stored = credentials ? undefined : yield* savedSession
          const login =
            credentials ?? (stored ? { env: stored.env, token: Redacted.make(stored.token) } : undefined)
          if (!login) return SignInMessage.NoSavedSession()
          const connection = yield* openEnvironment(client, login.env, login.token)
          return SignInMessage.SucceededSignIn({ connection })
        }).pipe(
          Effect.catchCause((c) =>
            forgetSession.pipe(
              Effect.ignore,
              Effect.as(SignInMessage.FailedSignIn({ error: failureMessage(c) })),
            ),
          ),
        )
    }),
  )
}
const SignIn = Html.component({
  name: "SignIn",
  model: SignInModel,
  message: SignInMessage,
  events: SignInEvent,
  restore: false,
})
  .make({
    init: ($) => $.set(SignInModel.Connecting()).run(Authenticate.make({ credentials: null })),
    update: {
      SubmittedCredentials: ($, { credentials }) =>
        $.model._tag === "Connecting"
          ? $.model
          : $.set(SignInModel.Connecting()).run(Authenticate.make({ credentials })),
      NoSavedSession: () => SignInModel.Ready({ error: "" }),
      FailedSignIn: (_, { error }) => SignInModel.Ready({ error }),
      SucceededSignIn: ($, { connection }) => $.emit(SignInEvent.SignedIn({ connection })),
    },
    view: (h, model) =>
      h.main.class("signin").children(
        h.div(
          Brand(h),
          h.form
            .class("card login stack")
            .attr("method", "post")
            .on("submit", ({ fields }) =>
              SignInMessage.SubmittedCredentials({
                credentials: { env: fields.environment, token: Redacted.make(fields.token.trim()) },
              }),
            )
            .children(
              h.div(
                h.h1("Open your ", h.em("workspace.")),
                h.p("Sign in to explore your data and manage releases."),
              ),
              EnvironmentInput(h, {
                initial: validEnvironment.test(requestedEnvironment) ? requestedEnvironment : "production",
              }),
              h.label(
                "Admin token or team token",
                h.input.attrs({
                  required: "",
                  name: "token",
                  type: "password",
                  autocomplete: "current-password",
                  placeholder: "Enter your access token",
                }),
              ),
              model._tag === "Ready" && !!model.error && Alert(h, { children: model.error }),
              h.button
                .class("primary")
                .attr("type", "submit")
                .disabled(model._tag === "Connecting")
                .children(model._tag === "Connecting" ? "Connecting…" : "Sign in", ArrowRight(h)),
              h.small
                .class("center inline")
                .children(LockKeyhole(h), "Your token is saved for this tab’s session."),
            ),
        ),
      ),
  })
  .pipe(Component.provide(Authenticate.layer))
class GetServerKey extends Query.Service<GetServerKey>()("workspace/GetServerKey", {
  args: { session: Session, attempt: Schema.Number },
  success: Credential,
  persist: false,
  error: RequestError,
  staleTime: 0,
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { read } = yield* ConsoleApi
      return ({ session }) =>
        read(Schema.Struct({ key: Schema.NonEmptyString }))(session, "key").pipe(
          Effect.map(({ key }) => Redacted.make(key)),
        )
    }),
  )
}
const KeyMessage = UiSchema.TaggedEnum({
  ToggledVisibility: {},
  ClickedCopy: {},
  ClickedRetry: {},
  RequestedClose: {},
  SucceededCopyKey: {},
  FailedCopyKey: { error: Schema.String },
})
const KeyEvents = UiSchema.TaggedEnum({ RequestedClose: {} })
const CopyKey = Command.make("workspace/CopyKey", { args: { key: Credential } }, ({ key }) =>
  copyText(Redacted.value(key), "Clipboard unavailable. Reveal the key to copy it manually.").pipe(
    Effect.matchCause({
      onSuccess: () => KeyMessage.SucceededCopyKey(),
      onFailure: (c) => KeyMessage.FailedCopyKey({ error: failureMessage(c) }),
    }),
  ),
)
const KeyDialog = Html.component({
  name: "KeyDialog",
  props: Schema.Struct({ session: Session }),
  message: KeyMessage,
  events: KeyEvents,
  restore: false,
  model: Schema.Struct({
    visible: Schema.Boolean,
    copied: Schema.Boolean,
    error: Schema.String,
    attempt: Schema.Number,
  }),
  queries: {
    key: {
      query: GetServerKey,
      args: ({ props, model }) => ({ session: props.session, attempt: model.attempt }),
    },
  },
})
  .make({
    init: () => ({ visible: false, copied: false, error: "", attempt: 0 }),
    update: {
      ToggledVisibility: ($) => $.evolve({ visible: (v) => !v }),
      ClickedCopy: ($) =>
        AsyncResult.isSuccess($.queries.key)
          ? $.evolve({ error: "" }).run(CopyKey.make({ key: $.queries.key.value }))
          : $.model,
      ClickedRetry: ($) => $.evolve({ attempt: (n) => n + 1 }),
      RequestedClose: ($) => $.emit(KeyEvents.RequestedClose()),
      SucceededCopyKey: ($) => $.evolve({ copied: true }),
      FailedCopyKey: ($, { error }) => $.evolve({ error, copied: false }),
    },
    view: (h, { visible, copied, error }) => {
      const { session } = h.props
      const result = h.queries.key
      const key = AsyncResult.isSuccess(result) ? Redacted.value(result.value) : undefined
      const close = KeyMessage.RequestedClose()
      return Modal(h, {
        title: "Server SDK key",
        label: session.env,
        close,
        children: h.div.class("modal-body stack").children(
          h.p(
            "Use this key in a trusted server environment. Keep it out of browsers, mobile apps and source control.",
          ),
          key
            ? group(
                h.div.class("inline").children(
                  h.input
                    .class("mono")
                    .attr("readonly", "")
                    .attr("autocomplete", "off")
                    .attr("aria-label", "SDK key")
                    .attr("type", visible ? "text" : "password")
                    .value(key),
                  h.button
                    .class("icon")
                    .attr("aria-label", visible ? "Hide key" : "Reveal key")
                    .on("click", KeyMessage.ToggledVisibility())
                    .children(visible ? EyeOff(h) : Eye(h)),
                  h.button
                    .on("click", KeyMessage.ClickedCopy())
                    .children(copied ? [Check(h), "Copied"] : [Copy(h), "Copy"]),
                ),
                error && Alert(h, { children: error }),
              )
            : ResourceState(h, {
                retry: KeyMessage.ClickedRetry(),
                error: AsyncResult.isFailure(result) ? failureMessage(result.cause) : undefined,
              }),
        ),
      })
    },
  })
  .pipe(Component.provide(GetServerKey.layer))
const WorkspaceModel = Schema.Struct({
  access: Access,
  published: Snapshot,
  draft: ConfigSchema,
  page: Page,
  action: Schema.UndefinedOr(Schema.Literals(["switch", "key", "publish", "config"])),
  editor: Schema.UndefinedOr(Schema.Struct({ original: Schema.optional(Schema.String), flag: FlagSchema })),
  notice: Schema.String,
  error: Schema.String,
})
const ConfigPayload = { config: ConfigSchema }
const Departure = UiSchema.TaggedEnum({
  SignOut: {},
  Discard: {},
  Restore: ConfigPayload,
  Switch: { env: Schema.String },
})
const WorkspaceMessage = UiSchema.TaggedEnum({
  SelectedPage: { page: Page },
  ClickedSwitch: {},
  ClickedKey: {},
  ClickedPublish: {},
  ClickedSignOut: {},
  ClickedDiscard: {},
  RequestedConfig: ConfigPayload,
  RequestedEditFlag: { flag: FlagSchema },
  RequestedCreateFlag: {},
  RequestedCreateExperiment: {},
  RequestedCreateVariables: {},
  RequestedSample: {},
  RequestedCloseEditor: {},
  SavedFlag: ConfigPayload,
  RequestedCloseDialog: {},
  RequestedEditConfig: {},
  SavedConfig: ConfigPayload,
  ChangedAccess: { access: Access },
  PublishedRelease: { snapshot: Snapshot },
  SubmittedReview: {},
  RequestedRestore: ConfigPayload,
  SubmittedEnvironment: { env: Schema.String },
  ExpiredNotice: {},
  ConfirmedDeparture: { intent: Departure },
  CancelledDeparture: {},
  SucceededSwitchEnvironment: { connection: Connection },
  FailedSwitchEnvironment: { error: Schema.String },
  SucceededSignOut: {},
  FailedSignOut: { error: Schema.String },
})
const WorkspaceEvents = UiSchema.TaggedEnum({ SignedOut: {}, ChangedEnvironment: { connection: Connection } })
const ConfirmDiscard = Command.make(
  "workspace/ConfirmDiscard",
  { args: { intent: Departure } },
  ({ intent }) =>
    Effect.sync(() =>
      window.confirm("Discard all unpublished changes?")
        ? WorkspaceMessage.ConfirmedDeparture({ intent })
        : WorkspaceMessage.CancelledDeparture(),
    ),
)
const SignOut = Command.make("workspace/SignOut", {}, () =>
  forgetSession.pipe(
    Effect.matchCause({
      onSuccess: () => WorkspaceMessage.SucceededSignOut(),
      onFailure: (c) => WorkspaceMessage.FailedSignOut({ error: failureMessage(c) }),
    }),
  ),
)
class SwitchEnvironment extends Command.Service<SwitchEnvironment>()("workspace/SwitchEnvironment", {
  args: { env: Schema.String, credential: Credential },
  success: WorkspaceMessage,
  mode: "switch",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient
      return ({ env, credential }) =>
        openEnvironment(client, env, credential).pipe(
          Effect.matchCause({
            onSuccess: (connection) => WorkspaceMessage.SucceededSwitchEnvironment({ connection }),
            onFailure: (c) => WorkspaceMessage.FailedSwitchEnvironment({ error: failureMessage(c) }),
          }),
        )
    }),
  )
}
const WorkspaceDef = Html.component({
  name: "Workspace",
  props: Schema.Struct({ connection: Connection }),
  model: WorkspaceModel,
  message: WorkspaceMessage,
  events: WorkspaceEvents,
  restore: false,
})
const dirtyDraft = (m: typeof WorkspaceModel.Type) => diff(m.published.config, m.draft).length > 0
const leave = (intent: typeof Departure.Type, confirmed = false) =>
  WorkspaceDef.update(($) => {
    if (!confirmed && dirtyDraft($.model)) return $.run(ConfirmDiscard.make({ intent }))
    switch (intent._tag) {
      case "Discard":
        return $.evolve({ draft: $.model.published.config, notice: "" })
      case "Restore":
        return $.evolve({ draft: intent.config, notice: "", page: "Feature flags" })
      case "SignOut":
        return $.run(SignOut.make())
      case "Switch":
        return $.evolve({ error: "" }).run(
          SwitchEnvironment.make({ env: intent.env, credential: $.props.connection.credential }),
        )
    }
  })
const closeDialog = WorkspaceDef.update(($) => $.evolve({ action: undefined, error: "" }))
const protectDraft = Subscription.make(
  "protect-draft",
  Stream.callback<never>(() =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const warn = (event: BeforeUnloadEvent) => {
          event.preventDefault()
          event.returnValue = true
        }
        window.addEventListener("beforeunload", warn)
        return warn
      }),
      (warn) => Effect.sync(() => window.removeEventListener("beforeunload", warn)),
    ),
  ),
)
const requestedDashboard = location.hash.match(/^#studio\/([a-z][a-z0-9_]{0,47})$/)?.[1]
const openStudio = !!requestedDashboard || location.hash === "#studio-reviews"
const Workspace = WorkspaceDef.make({
  init: ({
    props: {
      connection: { access, snapshot, session },
    },
  }) => ({
    access,
    published: snapshot,
    draft: snapshot.config,
    page: openStudio && session.env === requestedEnvironment ? "Studio" : "Feature flags",
    action: undefined,
    editor: undefined,
    notice: "",
    error: "",
  }),
  subscriptions: ({ model }) => [
    dirtyDraft(model) && protectDraft,
    model.notice
      ? Subscription.make("notice", model.notice, () =>
          Stream.fromEffect(Effect.sleep(4500).pipe(Effect.as(WorkspaceMessage.ExpiredNotice()))),
        )
      : false,
  ],
  update: {
    SelectedPage: ($, { page }) => $.evolve({ page }),
    ClickedSwitch: ($) => $.evolve({ action: "switch", error: "" }),
    ClickedKey: ($) => $.evolve({ action: "key" }),
    ClickedPublish: ($) => $.evolve({ action: "publish" }),
    ClickedSignOut: leave(Departure.SignOut()),
    ClickedDiscard: leave(Departure.Discard()),
    RequestedRestore: ($, { config }) => $.combine(leave(Departure.Restore({ config }))),
    SubmittedEnvironment: ($, { env }) => $.combine(leave(Departure.Switch({ env }))),
    ConfirmedDeparture: ($, { intent }) => $.combine(leave(intent, true)),
    CancelledDeparture: ($) => $.model,
    SucceededSwitchEnvironment: ($, { connection }) =>
      $.emit(WorkspaceEvents.ChangedEnvironment({ connection })),
    FailedSwitchEnvironment: ($, { error }) => $.evolve({ error }),
    SucceededSignOut: ($) => $.emit(WorkspaceEvents.SignedOut()),
    FailedSignOut: ($, { error }) => $.evolve({ error }),
    RequestedEditFlag: ($, { flag }) => $.evolve({ editor: { flag, original: flag.key } }),
    RequestedCreateFlag: ($) => $.evolve({ editor: { flag: newFlag(false) } }),
    RequestedCreateExperiment: ($) => $.evolve({ editor: { flag: newFlag(true) } }),
    RequestedCreateVariables: ($) => $.evolve({ editor: { flag: multivariateTemplate($.model.draft) } }),
    RequestedSample: ($) => $.evolve({ draft: sampleConfig, notice: "" }),
    RequestedConfig: ($, { config }) => $.evolve({ draft: config, notice: "" }),
    RequestedCloseEditor: ($) => $.evolve({ editor: undefined }),
    SavedFlag: ($, { config }) => $.evolve({ editor: undefined, draft: config, notice: "" }),
    RequestedEditConfig: ($) => $.evolve({ action: "config" }),
    RequestedCloseDialog: closeDialog,
    SavedConfig: ($, { config }) => $.combine(closeDialog).evolve({ draft: config, notice: "" }),
    ChangedAccess: ($, { access }) => $.evolve({ access }),
    PublishedRelease: ($, { snapshot }) =>
      $.combine(closeDialog).evolve({
        published: snapshot,
        draft: snapshot.config,
        notice: "Published version " + snapshot.version + " to " + $.props.connection.session.env + ".",
      }),
    SubmittedReview: ($) =>
      $.combine(closeDialog).evolve({
        draft: $.model.published.config,
        page: "Governance",
        notice: "Draft submitted for approval. Published flags are unchanged.",
      }),
    ExpiredNotice: ($) => $.evolve({ notice: "" }),
  },
  view: (h, { access, published, draft, action, page, editor, notice, error }) => {
    const { session } = h.props.connection
    const { actor } = access
    const readOnly = actor.role === "viewer" || actor.role === "reviewer"
    const admin = actor.role === "owner" || actor.role === "admin"
    const requiresReview = access.requireApproval || actor.role === "editor"
    const changes = diff(published.config, draft)
    const dirty = changes.length > 0
    const busy = h.isRunning(SwitchEnvironment)
    const close = WorkspaceMessage.RequestedCloseDialog()
    const edit = ({ flag }: { flag: typeof FlagSchema.Type }) => WorkspaceMessage.RequestedEditFlag({ flag })
    const replace = ({ config }: { config: typeof ConfigSchema.Type }) =>
      WorkspaceMessage.RequestedConfig({ config })
    const acceptRelease = ({ snapshot }: { snapshot: Snapshot }) =>
      WorkspaceMessage.PublishedRelease({ snapshot })
    const configEvents = {
      RequestedClose: () => close,
      RequestedEdit: () => WorkspaceMessage.RequestedEditConfig(),
      Saved: ({ config }: { config: typeof ConfigSchema.Type }) => WorkspaceMessage.SavedConfig({ config }),
    }
    return h.div.class("shell").children(
      h.aside(
        Brand(h),
        h.button
          .class("environment")
          .disabled(actor.role !== "owner")
          .on("click", WorkspaceMessage.ClickedSwitch())
          .children(Globe2(h, { className: "environment-icon" }), h.span(session.env), ChevronDown(h)),
        h.nav.attr("aria-label", "Workspace").children(
          navigation
            .filter(([name]) => !["Audiences", "Integrations"].includes(name) || admin)
            .map(([name, Icon, short]) =>
              h.button
                .attr("aria-label", name)
                .attr("aria-current", page === name ? "page" : undefined)
                .on("click", WorkspaceMessage.SelectedPage({ page: name }))
                .key(name)
                .children(
                  Icon(h),
                  h.span.class("full-label").children(name),
                  h.span.class("short-label").children(short),
                ),
            ),
        ),
        h.div
          .class("account")
          .children(
            h.div.class("full-label operator").children(h.strong(actor.name), h.small(actor.role)),
            admin &&
              h.button
                .attr("aria-label", "SDK key")
                .attr("title", "SDK key")
                .on("click", WorkspaceMessage.ClickedKey())
                .children(KeyRound(h), h.span.class("full-label").children("SDK key")),
            h.button
              .attr("aria-label", "Sign out")
              .attr("title", "Sign out")
              .on("click", WorkspaceMessage.ClickedSignOut())
              .children(LogOut(h), h.span.class("full-label").children("Sign out")),
          ),
      ),
      h.div.class("workspace").children(
        h.header(
          h.div
            .class("inline")
            .children(
              h.span.class(dirty ? "dot amber" : "dot"),
              dirty
                ? h.span(
                    String(changes.length),
                    " ",
                    h.span.class("full-label").children("unpublished "),
                    "change",
                    changes.length === 1 ? "" : "s",
                  )
                : published.version
                  ? "Published"
                  : "Unpublished",
              h.span.class("badge mono").children("v", String(published.version)),
            ),
          h.div.class("inline").children(
            dirty &&
              h.button
                .class("ghost icon")
                .attr("title", "Discard changes")
                .attr("aria-label", "Discard changes")
                .on("click", WorkspaceMessage.ClickedDiscard())
                .key("discard")
                .children(RotateCcw(h)),
            readOnly
              ? h.span.class("badge").children(actor.role)
              : h.button
                  .attr("aria-label", requiresReview ? "Request approval" : "Review & publish")
                  .class(dirty ? "primary" : "")
                  .disabled(!dirty)
                  .on("click", WorkspaceMessage.ClickedPublish())
                  .key("publish")
                  .children(
                    Upload(h),
                    h.span
                      .class("full-label")
                      .children(requiresReview ? "Request approval" : "Review & publish"),
                    h.span.class("short-label").children("Review"),
                  ),
          ),
        ),
        h.main.class("content").children(
          notice && Alert(h, { success: true, children: notice }),
          error && !action && Alert(h, { children: error }),
          page === "Feature flags" &&
            Flags(h, {
              props: { config: draft, readOnly, sample: !Object.keys(draft.segments).length },
              onEmit: {
                RequestedConfig: replace,
                RequestedEdit: edit,
                RequestedCreate: () => WorkspaceMessage.RequestedCreateFlag(),
                RequestedSample: () => WorkspaceMessage.RequestedSample(),
              },
            }),
          page === "Variables" &&
            VariableCatalog(h, {
              props: { config: draft, readOnly },
              onEmit: {
                RequestedEdit: edit,
                RequestedCreate: () => WorkspaceMessage.RequestedCreateVariables(),
              },
            }),
          page === "Experiments" &&
            Experiments(h, {
              props: { config: draft, published: published.config, session, readOnly },
              onEmit: {
                RequestedEdit: edit,
                RequestedCreate: () => WorkspaceMessage.RequestedCreateExperiment(),
              },
            }),
          page === "Simulator" &&
            Simulator(h, {
              key: published.version + String(dirty),
              props: { config: draft, published: published.config },
            }),
          page === "Configuration" &&
            ConfigEditor(h, {
              key: "view",
              props: { config: draft, editing: false, editable: !readOnly },
              onEmit: configEvents,
            }),
          page === "Audiences" &&
            admin &&
            Audiences(h, { props: { config: draft, session, admin }, onEmit: { RequestedConfig: replace } }),
          page === "Event catalog" &&
            Events(h, {
              props: { config: draft, session, admin, readOnly },
              onEmit: { RequestedConfig: replace },
            }),
          page === "Analytics" &&
            Analytics(h, {
              props: { draft, session, admin, readOnly },
              onEmit: { RequestedConfig: replace },
            }),
          page === "Studio" &&
            Studio(h, {
              props: {
                session,
                access,
                draft,
                dashboard: session.env === requestedEnvironment ? requestedDashboard : undefined,
              },
              onEmit: { RequestedConfig: replace },
              fallback: (result) =>
                h.p(
                  result._tag === "Failure"
                    ? "Unable to load Studio. Reload the page to retry."
                    : "Loading Studio…",
                ),
            }),
          page === "Integrations" && admin && Integrations(h, { props: { session } }),
          page === "Governance" &&
            Governance(h, {
              key: dirty ? "draft" : "published",
              props: { session, access, published, dirty },
              onEmit: {
                ChangedAccess: ({ access }) => WorkspaceMessage.ChangedAccess({ access }),
                Published: acceptRelease,
              },
            }),
          page === "History" &&
            History(h, {
              key: String(published.version),
              props: { session, current: published, restore: !readOnly },
              onEmit: {
                RequestedRestore: ({ config }) => WorkspaceMessage.RequestedRestore({ config }),
              },
            }),
        ),
      ),
      editor &&
        FlagEditor(h, {
          props: { ...editor, config: draft },
          onEmit: {
            RequestedClose: () => WorkspaceMessage.RequestedCloseEditor(),
            Saved: ({ config }) => WorkspaceMessage.SavedFlag({ config }),
          },
        }),
      action === "switch" &&
        Modal(h, {
          title: "Open environment",
          close: busy ? undefined : close,
          children: h.form
            .class("modal-body stack")
            .on("submit", ({ fields }) => WorkspaceMessage.SubmittedEnvironment({ env: fields.environment }))
            .children(
              EnvironmentInput(h, { initial: session.env }),
              h.p(
                "Open an existing environment or start a new one by entering its name. Each has its own flags and SDK key.",
              ),
              error && Alert(h, { children: error }),
              h.button.class("primary").disabled(busy).children("Open environment", ArrowRight(h)),
            ),
        }),
      action === "key" && KeyDialog(h, { props: { session }, onEmit: () => close }),
      action === "config" &&
        ConfigEditor(h, {
          key: "editor",
          props: { config: draft, editing: true, editable: true },
          onEmit: configEvents,
        }),
      action === "publish" &&
        Review(h, {
          props: { session, current: published, draft, requestApproval: requiresReview },
          onEmit: {
            RequestedClose: () => close,
            Published: acceptRelease,
            Submitted: () => WorkspaceMessage.SubmittedReview(),
          },
        }),
    )
  },
}).pipe(
  Component.provide(SwitchEnvironment.layer),
  Component.provide(({ connection }) => ConsoleApi.layer(connection.credential)),
)

const AppMessage = UiSchema.TaggedEnum({
  SignedIn: { connection: Connection },
  ChangedEnvironment: { connection: Connection },
  SignedOut: {},
})
const App = Html.component({
  name: "Waystone",
  model: Schema.NullOr(Connection),
  message: AppMessage,
  restore: false,
}).make({
  init: () => null,
  update: {
    SignedIn: (_, { connection }) => connection,
    ChangedEnvironment: (_, { connection }) => connection,
    SignedOut: () => null,
  },
  view: (h, connection) =>
    connection
      ? Workspace(h, {
          key: connection.session.scope,
          props: { connection },
          onEmit: {
            SignedOut: () => AppMessage.SignedOut(),
            ChangedEnvironment: ({ connection }) => AppMessage.ChangedEnvironment({ connection }),
          },
        })
      : SignIn(h, { onEmit: { SignedIn: ({ connection }) => AppMessage.SignedIn({ connection }) } }),
})
start(
  BrowserHost.mount(App, {}, document.getElementById("root")!, { head: false }).pipe(
    Layer.provide(FetchHttpClient.layer),
  ),
)
