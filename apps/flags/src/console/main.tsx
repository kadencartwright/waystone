import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Option, Redacted, Schema } from "effect"
import { screen, mount, viewChild } from "./screen"
import type { FormEvent, Markup } from "./jsx-runtime"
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
import { requestEffect, getResource, type Access, type Snapshot, type Session } from "./api"
import { Alert, Brand, Modal, ResourceState, errorText } from "./ui"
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
const Studio =
  (props: Parameters<typeof import("./studio").Studio>[0]): Markup =>
  (h, key) =>
    LazyStudio(h, {
      key,
      props: Redacted.make(props),
      fallback: (result) =>
        h.p(
          result._tag === "Failure" ? "Unable to load Studio. Reload the page to retry." : "Loading Studio…",
        ),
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
      snapshot: requestEffect<Snapshot>(session, "config"),
      access: requestEffect<Access>(session, "session"),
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

function EnvironmentInput({ initial }: { initial: string }) {
  return (
    <label>
      Environment
      <input
        required
        name="environment"
        autoComplete="off"
        spellCheck={false}
        pattern={environmentPattern}
        title="Start with a lowercase letter. Use up to 48 lowercase letters, digits or hyphens."
        defaultValue={initial}
      />
    </label>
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
        viewChild(h, "brand", <Brand />),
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
            viewChild(
              h,
              "environment",
              <EnvironmentInput
                initial={validEnvironment.test(requestedEnvironment) ? requestedEnvironment : "production"}
              />,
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
            model._tag === "Ready" && !!model.error && viewChild(h, "error", <Alert>{model.error}</Alert>),
            h.button
              .class("primary")
              .attr("type", "submit")
              .disabled(model._tag === "Connecting")
              .children(
                model._tag === "Connecting" ? "Connecting…" : "Sign in",
                viewChild(h, "submit", <ArrowRight />),
              ),
            h.small
              .class("center inline")
              .children(viewChild(h, "lock", <LockKeyhole />), "Your token is saved for this tab’s session."),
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
    const error = ""
    return { resourceAttempt, resourceResult, visible, copied, error }
  },
  (ui, { session, close }) => {
    const resource = getResource<{ key: string }>(ui, session, "key")
    const [visible, show] = ui.bind("visible")
    const [copied, copy] = ui.bind("copied")
    const [error, setError] = ui.bind("error")
    const key = resource.data?.key
    return (
      <Modal title="Server SDK key" label={session.env} close={close}>
        <div className="modal-body stack">
          <p>
            Use this key in a trusted server environment. Keep it out of browsers, mobile apps and source
            control.
          </p>
          {key ? (
            <>
              <div className="inline">
                <input
                  className="mono"
                  readOnly
                  autoComplete="off"
                  aria-label="SDK key"
                  type={visible ? "text" : "password"}
                  value={key}
                />
                <button
                  className="icon"
                  aria-label={visible ? "Hide key" : "Reveal key"}
                  onClick={() => show(!visible)}
                >
                  {visible ? <EyeOff /> : <Eye />}
                </button>
                <button
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(key)
                      copy(true)
                      setError("")
                    } catch {
                      setError("Clipboard unavailable. Reveal the key to copy it manually.")
                    }
                  }}
                >
                  {copied ? (
                    <>
                      <Check />
                      Copied
                    </>
                  ) : (
                    <>
                      <Copy />
                      Copy
                    </>
                  )}
                </button>
              </div>
              {error && <Alert>{error}</Alert>}
            </>
          ) : (
            <ResourceState {...resource} />
          )}
        </div>
      </Modal>
    )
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
    const error = ""
    const busy = false
    return { access, published, draft, page, action, editor, notice, error, busy }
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
    const [error, setError] = ui.bind("error")
    const [busy, setBusy] = ui.bind("busy")
    const changes = ui.memo("changes", () => diff(published.config, draft), [published.config, draft])
    const dirty = changes.length > 0
    const close = () => {
      setError("")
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
    ui.observe(
      "dismiss-notice",
      () => {
        if (!notice) return
        const timeout = setTimeout(() => setNotice(""), 4500)
        return () => clearTimeout(timeout)
      },
      [notice],
    )

    async function switchEnvironment(e: FormEvent<HTMLFormElement>) {
      e.preventDefault()
      if (!confirmDiscard()) return
      const target = { ...session, env: String(new FormData(e.currentTarget).get("environment")) }
      setBusy(true)
      try {
        const next = await Effect.runPromise(openEnvironment(target))
        const { snapshot } = next
        connect(next)
        setAccess(next.access)
        setPublished(snapshot)
        setDraft(snapshot.config)
        close()
      } catch (err) {
        setError(errorText(err))
      } finally {
        setBusy(false)
      }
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
    return (
      <div className="shell">
        <aside>
          <Brand />
          <button
            className="environment"
            disabled={actor.role !== "owner"}
            onClick={() => setAction("switch")}
          >
            <Globe2 className="environment-icon" />
            <span>{session.env}</span>
            <ChevronDown />
          </button>
          <nav aria-label="Workspace">
            {navigation
              .filter(([name]) => !["Audiences", "Integrations"].includes(name) || admin)
              .map(([name, Icon, short]) => (
                <button
                  key={name}
                  aria-label={name}
                  aria-current={page === name ? "page" : undefined}
                  onClick={() => setPage(name)}
                >
                  <Icon />
                  <span className="full-label">{name}</span>
                  <span className="short-label">{short}</span>
                </button>
              ))}
          </nav>
          <div className="account">
            <div className="full-label operator">
              <strong>{actor.name}</strong>
              <small>{actor.role}</small>
            </div>
            {admin && (
              <button aria-label="SDK key" title="SDK key" onClick={() => setAction("key")}>
                <KeyRound />
                <span className="full-label">SDK key</span>
              </button>
            )}
            <button
              aria-label="Sign out"
              title="Sign out"
              onClick={() => {
                if (confirmDiscard()) logout()
              }}
            >
              <LogOut />
              <span className="full-label">Sign out</span>
            </button>
          </div>
        </aside>
        <div className="workspace">
          <header>
            <div className="inline">
              <span className={dirty ? "dot amber" : "dot"} />
              {dirty ? (
                <span>
                  {changes.length} <span className="full-label">unpublished </span>change
                  {changes.length === 1 ? "" : "s"}
                </span>
              ) : published.version ? (
                "Published"
              ) : (
                "Unpublished"
              )}
              <span className="badge mono">v{published.version}</span>
            </div>
            <div className="inline">
              {dirty && (
                <button
                  className="ghost icon"
                  title="Discard changes"
                  key="discard"
                  aria-label="Discard changes"
                  onClick={() => {
                    if (confirmDiscard()) replace(published.config)
                  }}
                >
                  <RotateCcw />
                </button>
              )}
              {readOnly ? (
                <span className="badge">{actor.role}</span>
              ) : (
                <button
                  aria-label={requiresReview ? "Request approval" : "Review & publish"}
                  key="publish"
                  className={dirty ? "primary" : ""}
                  disabled={!dirty}
                  onClick={() => setAction("publish")}
                >
                  <Upload />
                  <span className="full-label">
                    {requiresReview ? "Request approval" : "Review & publish"}
                  </span>
                  <span className="short-label">Review</span>
                </button>
              )}
            </div>
          </header>
          <main className="content">
            {notice && <Alert success>{notice}</Alert>}
            {page === "Feature flags" && (
              <Flags
                readOnly={readOnly}
                config={draft}
                update={replace}
                edit={edit}
                create={() => launch(false)}
                sample={Object.keys(draft.segments).length === 0 ? () => replace(sampleConfig) : undefined}
              />
            )}
            {page === "Variables" && (
              <VariableCatalog
                readOnly={readOnly}
                config={draft}
                edit={edit}
                create={() => setEditor({ flag: multivariateTemplate(draft) })}
              />
            )}
            {page === "Experiments" && (
              <Experiments
                readOnly={readOnly}
                session={session}
                config={draft}
                published={published.config}
                edit={edit}
                create={() => launch(true)}
              />
            )}
            {page === "Simulator" && (
              <Simulator
                key={published.version + String(dirty)}
                config={draft}
                published={published.config}
              />
            )}
            {page === "Configuration" && (
              <ConfigEditor config={draft} edit={readOnly ? undefined : () => setAction("config")} />
            )}
            {page === "Audiences" && admin && (
              <Audiences config={draft} session={session} update={replace} admin={admin} />
            )}
            {page === "Event catalog" && (
              <Events config={draft} session={session} update={replace} admin={admin} readOnly={readOnly} />
            )}
            {page === "Analytics" && (
              <Analytics
                admin={admin}
                key={session.env}
                session={session}
                draft={draft}
                update={replace}
                readOnly={readOnly}
              />
            )}
            {page === "Studio" && <Studio session={session} access={access} draft={draft} update={replace} />}
            {page === "Integrations" && admin && <Integrations key={session.env} session={session} />}
            {page === "Governance" && (
              <Governance
                key={dirty ? "draft" : "published"}
                session={session}
                access={access}
                setAccess={setAccess}
                published={published}
                dirty={dirty}
                acceptRelease={acceptRelease}
              />
            )}
            {page === "History" && (
              <History
                key={published.version}
                session={session}
                current={published}
                restore={
                  readOnly
                    ? undefined
                    : (config) => {
                        if (!confirmDiscard()) return
                        replace(config)
                        setPage("Feature flags")
                      }
                }
              />
            )}
          </main>
        </div>
        {editor && (
          <FlagEditor
            {...editor}
            config={draft}
            close={() => setEditor(undefined)}
            update={(config) => {
              replace(config)
              setEditor(undefined)
            }}
          />
        )}
        {action === "switch" && (
          <Modal
            title="Open environment"
            close={() => {
              if (!busy) close()
            }}
          >
            <form className="modal-body stack" onSubmit={switchEnvironment}>
              <EnvironmentInput initial={session.env} />
              <p>
                Open an existing environment or start a new one by entering its name. Each has its own flags
                and SDK key.
              </p>
              {error && <Alert>{error}</Alert>}
              <button className="primary" disabled={busy}>
                Open environment
                <ArrowRight />
              </button>
            </form>
          </Modal>
        )}
        {action === "key" && <KeyDialog close={close} session={session} />}
        {action === "config" && (
          <ConfigEditor
            config={draft}
            close={close}
            update={(config) => {
              replace(config)
              close()
            }}
          />
        )}
        {action === "publish" && (
          <Review
            session={session}
            current={published}
            draft={draft}
            changes={changes}
            close={close}
            publish={acceptRelease}
            requestApproval={requiresReview}
            submitted={() => {
              setDraft(published.config)
              setPage("Governance")
              setNotice("Draft submitted for approval. Published flags are unchanged.")
              close()
            }}
          />
        )}
      </div>
    )
  },
)

const login: Markup = (h, key) =>
  SignIn(h, {
    key,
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
    return (
      <Workspace
        key={Redacted.value(current).session.env}
        connection={current}
        connect={(next) => setConnection(Redacted.make(next))}
        logout={() => {
          sessionStorage.removeItem(storageKey)
          setConnection(undefined)
        }}
      />
    )
  },
)
mount(<App />)
