import { group, type UI, handle } from "./view"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Option, Redacted, Schema } from "effect"
import { copyText, screen, mount, viewChild } from "./screen"
import type { FormEvent, Markup } from "./view"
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
import { sampleConfig } from "../core/sample.js"
import type { Config, Flag as FlagDefinition } from "../core/types.js"
import { request, getResource, type Access, type Snapshot, type Session } from "./api"
import { Alert, Brand, Modal, ResourceState } from "./ui"
import { FlagEditor, newFlag } from "./editor"
import { Flags, Simulator } from "./flags"
import { ConfigEditor, History, Review, diff } from "./releases"
import { VariableCatalog, multivariateTemplate } from "./catalog"
import { Experiments } from "./experiments"
import { Audiences } from "./audiences"
import { Events } from "./events"
import { Analytics } from "./analytics"
import { Integrations } from "./integrations"
import { Governance } from "./governance"
import "@fontsource-variable/dm-sans"
import "@fontsource/instrument-serif/latin-400-italic.css"
import "@fontsource/ibm-plex-mono/latin-500.css"
import "./styles.css"

const LazyStudio = Component.lazy("Studio", () => import("./studio").then((m) => m.Studio.component))
const Studio = (h: UI, props: Parameters<typeof import("./studio").Studio>[1], key = "studio") =>
  LazyStudio(h, {
    key,
    props: Redacted.make(props),
    fallback: (result) =>
      h.p(result._tag === "Failure" ? "Unable to load Studio. Reload the page to retry." : "Loading Studio…"),
  })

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
type Page = (typeof navigation)[number][0]
type Connection = { session: Session; snapshot: Snapshot; access: Access }

const validEnvironment = new RegExp("^" + environmentPattern + "$")
const decodeSession = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      env: Schema.String.check(Schema.isPattern(validEnvironment)),
      token: Schema.NonEmptyString,
    }),
  ),
)

function openEnvironment(session: Session): Effect.Effect<Connection, Error> {
  return Effect.all(
    {
      snapshot: request<Snapshot>(session, "config"),
      access: request<Access>(session, "session"),
    },
    { concurrency: "unbounded" },
  ).pipe(
    Effect.tap(() =>
      Effect.try({
        try: () => sessionStorage.setItem(storageKey, JSON.stringify(session)),
        catch: () => new Error("Unable to save a session in this tab."),
      }),
    ),
    Effect.map(({ snapshot, access }) => ({ session, snapshot, access })),
  )
}

type Action = "switch" | "key" | "publish" | "config"

function EnvironmentInput(h: UI, { initial }: { initial: string }) {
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
const ProtectedConnection = Schema.Redacted(
  Schema.declare<Connection>(
    (value): value is Connection =>
      !!value && typeof value === "object" && "session" in value && "snapshot" in value && "access" in value,
  ),
  { disallowJsonEncode: true },
)
const SignInModel = UiSchema.TaggedEnum({ Connecting: {}, Ready: { error: Schema.String } })
const SignInMessage = UiSchema.TaggedEnum({
  SubmittedCredentials: { credentials: Credentials },
  NoSavedSession: {},
  SucceededSignIn: { connection: ProtectedConnection },
  FailedSignIn: { error: Schema.String },
})
const SignInEvent = UiSchema.TaggedEnum({ SignedIn: { connection: ProtectedConnection } })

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
const Authenticate = Command.make(
  "SignIn/Authenticate",
  { args: { credentials: Schema.NullOr(Credentials) }, mode: "switch" },
  ({ credentials }) =>
    Effect.gen(function* () {
      const session = credentials
        ? { env: credentials.env, token: Redacted.value(credentials.token) }
        : yield* savedSession
      if (!session) return SignInMessage.NoSavedSession()
      const connection = yield* openEnvironment(session)
      return SignInMessage.SucceededSignIn({ connection: Redacted.make(connection) })
    }).pipe(
      Effect.catch((error) =>
        Effect.try(() => sessionStorage.removeItem(storageKey)).pipe(
          Effect.ignore,
          Effect.as(SignInMessage.FailedSignIn({ error: error.message })),
        ),
      ),
    ),
)

const SignIn = Html.component({
  name: "SignIn",
  model: SignInModel,
  message: SignInMessage,
  events: SignInEvent,
  restore: false,
}).make({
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
        viewChild(h, "brand", (h) => Brand(h)),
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
            viewChild(h, "environment", (h) =>
              EnvironmentInput(h, {
                initial: validEnvironment.test(requestedEnvironment) ? requestedEnvironment : "production",
              }),
            ),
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
            model._tag === "Ready" &&
              !!model.error &&
              viewChild(h, "error", (h) => Alert(h, { children: model.error })),
            h.button
              .class("primary")
              .attr("type", "submit")
              .disabled(model._tag === "Connecting")
              .children(
                model._tag === "Connecting" ? "Connecting…" : "Sign in",
                viewChild(h, "submit", (h) => ArrowRight(h)),
              ),
            h.small.class("center inline").children(
              viewChild(h, "lock", (h) => LockKeyhole(h)),
              "Your token is saved for this tab’s session.",
            ),
          ),
      ),
    ),
})

const KeyDialog = screen(
  "KeyDialog",
  (_: { session: Session; close: () => void }) => {
    const resourceAttempt = 0
    const resourceResult: { data?: { key: string }; error?: string } = {}
    const visible = false
    const copied = false
    return { resourceAttempt, resourceResult, visible, copied }
  },
  (ui, { session, close }) => {
    const resource = getResource<{ key: string }>(ui, session, "key")
    const [visible, show] = ui.bind("visible")
    const [copied, copy] = ui.bind("copied")
    const { run, error } = ui.action("copy")
    const key = resource.data?.key
    return (h) => {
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
                    .on(
                      "click",
                      handle(() => show(!visible)),
                    )
                    .children(visible ? EyeOff(h) : Eye(h)),
                  h.button
                    .on(
                      "click",
                      handle(() =>
                        run(
                          copyText(key, "Clipboard unavailable. Reveal the key to copy it manually.").pipe(
                            Effect.map(() => copy(true)),
                          ),
                        ),
                      ),
                    )
                    .children(copied ? [Check(h), "Copied"] : [Copy(h), "Copy"]),
                ),
                error && Alert(h, { children: error }),
              )
            : ResourceState(h, { ...resource }),
        ),
      })
    }
  },
)

const Workspace = screen(
  "Workspace",
  ({
    connection,
  }: {
    connection: Redacted.Redacted<Connection>
    connect: (next: Connection) => void
    logout: () => void
  }) => {
    const { access, snapshot: published, session } = Redacted.value(connection)
    const draft = published.config
    const page = (
      (location.hash.startsWith("#studio/") || location.hash === "#studio-reviews") &&
      requestedEnvironment === session.env
        ? "Studio"
        : "Feature flags"
    ) as Page
    const action = undefined as Action | undefined
    const editor = undefined as { original?: string; flag: FlagDefinition } | undefined
    const notice = ""
    return { access, published, draft, page, action, editor, notice }
  },
  (ui, { connection, connect, logout }) => {
    const { session } = Redacted.value(connection)
    const [access, setAccess] = ui.bind("access")
    const { actor } = access
    const readOnly = actor.role === "viewer" || actor.role === "reviewer"
    const admin = actor.role === "owner" || actor.role === "admin"
    const requiresReview = access.requireApproval || actor.role === "editor"
    const [published, setPublished] = ui.bind("published")
    const [draft, setDraft] = ui.bind("draft")
    const [page, setPage] = ui.bind("page")
    const [action, setAction] = ui.bind("action")
    const [editor, setEditor] = ui.bind("editor")
    const [notice, setNotice] = ui.bind("notice")
    const { busy, error, run, clearError } = ui.action()
    const changes = ui.memo("changes", () => diff(published.config, draft), [published.config, draft])
    const dirty = changes.length > 0
    const close = () => {
      clearError()
      setAction(undefined)
    }
    const confirmDiscard = () => !dirty || window.confirm("Discard all unpublished changes?")
    ui.observe(
      "protect-edits",
      () => {
        if (!dirty) return
        const handler = (event: BeforeUnloadEvent) => {
          event.preventDefault()
          event.returnValue = true
        }
        window.addEventListener("beforeunload", handler)
        return () => window.removeEventListener("beforeunload", handler)
      },
      [dirty],
    )
    ui.effect(
      "dismiss-notice",
      notice ? Effect.sleep(4500).pipe(Effect.map(() => setNotice(""))) : Effect.void,
      [notice],
    )

    function switchEnvironment(e: FormEvent<HTMLFormElement>) {
      e.preventDefault()
      if (!confirmDiscard()) return
      const target = { ...session, env: String(new FormData(e.currentTarget).get("environment")) }
      run(
        Effect.gen(function* () {
          const next = yield* openEnvironment(target)
          const { snapshot } = next
          connect(next)
          setAccess(next.access)
          setPublished(snapshot)
          setDraft(snapshot.config)
          close()
        }),
      )
    }
    const edit = (flag: FlagDefinition) => setEditor({ original: flag.key, flag })
    function replace(config: Config) {
      setDraft(config)
      setNotice("")
    }
    const launch = (experiment: boolean) => setEditor({ flag: newFlag(experiment) })
    const acceptRelease = (next: Snapshot) => {
      setPublished(next)
      setDraft(next.config)
      setNotice(`Published version ${next.version} to ${session.env}.`)
      close()
    }
    return (h) => {
      return h.div.class("shell").children(
        h.aside(
          Brand(h),
          h.button
            .class("environment")
            .disabled(actor.role !== "owner")
            .on(
              "click",
              handle(() => setAction("switch")),
            )
            .children(Globe2(h, { className: "environment-icon" }), h.span(session.env), ChevronDown(h)),
          h.nav.attr("aria-label", "Workspace").children(
            navigation
              .filter(([name]) => !["Audiences", "Integrations"].includes(name) || admin)
              .map(([name, Icon, short]) =>
                h.button
                  .attr("aria-label", name)
                  .attr("aria-current", page === name ? "page" : undefined)
                  .on(
                    "click",
                    handle(() => setPage(name)),
                  )
                  .key(name)
                  .children(
                    Icon(h),
                    h.span.class("full-label").children(name),
                    h.span.class("short-label").children(short),
                  ),
              ),
          ),
          h.div.class("account").children(
            h.div.class("full-label operator").children(h.strong(actor.name), h.small(actor.role)),
            admin &&
              h.button
                .attr("aria-label", "SDK key")
                .attr("title", "SDK key")
                .on(
                  "click",
                  handle(() => setAction("key")),
                )
                .children(KeyRound(h), h.span.class("full-label").children("SDK key")),
            h.button
              .attr("aria-label", "Sign out")
              .attr("title", "Sign out")
              .on(
                "click",
                handle(() => {
                  if (confirmDiscard()) logout()
                }),
              )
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
                  .on(
                    "click",
                    handle(() => {
                      if (confirmDiscard()) replace(published.config)
                    }),
                  )
                  .key("discard")
                  .children(RotateCcw(h)),
              readOnly
                ? h.span.class("badge").children(actor.role)
                : h.button
                    .attr("aria-label", requiresReview ? "Request approval" : "Review & publish")
                    .class(dirty ? "primary" : "")
                    .disabled(!dirty)
                    .on(
                      "click",
                      handle(() => setAction("publish")),
                    )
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
            page === "Feature flags" &&
              Flags(h, {
                readOnly,
                config: draft,
                update: replace,
                edit,
                create: () => launch(false),
                sample: Object.keys(draft.segments).length === 0 ? () => replace(sampleConfig) : undefined,
              }),
            page === "Variables" &&
              VariableCatalog(h, {
                readOnly,
                config: draft,
                edit,
                create: () => setEditor({ flag: multivariateTemplate(draft) }),
              }),
            page === "Experiments" &&
              Experiments(h, {
                readOnly,
                session,
                config: draft,
                published: published.config,
                edit,
                create: () => launch(true),
              }),
            page === "Simulator" &&
              Simulator(h, { config: draft, published: published.config }, published.version + String(dirty)),
            page === "Configuration" &&
              ConfigEditor(h, { config: draft, edit: readOnly ? undefined : () => setAction("config") }),
            page === "Audiences" && admin && Audiences(h, { config: draft, session, update: replace, admin }),
            page === "Event catalog" &&
              Events(h, { config: draft, session, update: replace, admin, readOnly }),
            page === "Analytics" &&
              Analytics(h, { admin, session, draft, update: replace, readOnly }, session.env),
            page === "Studio" && Studio(h, { session, access, draft, update: replace }),
            page === "Integrations" && admin && Integrations(h, { session }, session.env),
            page === "Governance" &&
              Governance(
                h,
                { session, access, setAccess, published, dirty, acceptRelease },
                dirty ? "draft" : "published",
              ),
            page === "History" &&
              History(
                h,
                {
                  session,
                  current: published,
                  restore: readOnly
                    ? undefined
                    : (config) => {
                        if (!confirmDiscard()) return
                        replace(config)
                        setPage("Feature flags")
                      },
                },
                String(published.version),
              ),
          ),
        ),
        editor &&
          FlagEditor(h, {
            ...editor,
            config: draft,
            close: () => setEditor(undefined),
            update: (config) => {
              replace(config)
              setEditor(undefined)
            },
          }),
        action === "switch" &&
          Modal(h, {
            title: "Open environment",
            close: () => {
              if (!busy) close()
            },
            children: h.form
              .class("modal-body stack")
              .prop("onsubmit", switchEnvironment)
              .children(
                EnvironmentInput(h, { initial: session.env }),
                h.p(
                  "Open an existing environment or start a new one by entering its name. Each has its own flags and SDK key.",
                ),
                error && Alert(h, { children: error }),
                h.button.class("primary").disabled(busy).children("Open environment", ArrowRight(h)),
              ),
          }),
        action === "key" && KeyDialog(h, { close, session }),
        action === "config" &&
          ConfigEditor(h, {
            config: draft,
            close,
            update: (config) => {
              replace(config)
              close()
            },
          }),
        action === "publish" &&
          Review(h, {
            session,
            current: published,
            draft,
            changes,
            close,
            publish: acceptRelease,
            requestApproval: requiresReview,
            submitted: () => {
              setDraft(published.config)
              setPage("Governance")
              setNotice("Draft submitted for approval. Published flags are unchanged.")
              close()
            },
          }),
      )
    }
  },
)

const login: Markup = (h) =>
  SignIn(h, {
    key: "login",
    onEmit: {
      SignedIn: ({ connection }) => ({ _tag: "ChangedField", name: "connection", update: () => connection }),
    },
  })

const App = screen(
  "App",
  () => ({ connection: undefined as Redacted.Redacted<Connection> | undefined }),
  (ui) => {
    const [current, setConnection] = ui.bind("connection")
    if (!current) return login
    return (h) => {
      return Workspace(
        h,
        {
          connection: current,
          connect: (next) => setConnection(Redacted.make(next)),
          logout: () => {
            sessionStorage.removeItem(storageKey)
            setConnection(undefined)
          },
        },
        Redacted.value(current).session.env,
      )
    }
  },
)
mount((h) => App(h, {}))
