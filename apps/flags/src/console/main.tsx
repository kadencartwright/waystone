import { useEffect, useMemo, useState, type FormEvent } from "react"
import { createRoot } from "react-dom/client"
import {
  ArrowRight,
  Workflow,
  Users,
  ChartNoAxesColumn,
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
} from "lucide-react"
import { sampleConfig } from "../core/sample.js"
import type { Config, Flag as FlagDefinition } from "../core/types.js"
import { request, useResource, type Access, type Snapshot, type Session } from "./api"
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
import "./styles.css"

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
  ["Configuration", Braces, "Config"],
  ["History", HistoryIcon, "History"],
  ["Governance", ShieldCheck, "Reviews"],
  ["Integrations", Plug, "Connect"],
] as const
type Page = (typeof navigation)[number][0]
type Connection = { session: Session; snapshot: Snapshot; access: Access }
async function openEnvironment(session: Session): Promise<Connection> {
  const [snapshot, access] = await Promise.all([
    request<Snapshot>(session, "config"),
    request<Access>(session, "session"),
  ])
  return { session, snapshot, access }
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

function SignIn({ connect }: { connect: (connection: Connection) => void }) {
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(() => Boolean(sessionStorage.getItem(storageKey)))
  async function authenticate(session: Session) {
    setBusy(true)
    setError("")
    try {
      connect(await openEnvironment(session))
    } catch (err) {
      sessionStorage.removeItem(storageKey)
      setBusy(false)
      setError(errorText(err))
    }
  }
  useEffect(() => {
    const stored = sessionStorage.getItem(storageKey)
    if (stored) {
      try {
        void authenticate(JSON.parse(stored))
      } catch {
        sessionStorage.removeItem(storageKey)
        setBusy(false)
      }
    }
  }, [])
  return (
    <main className="signin">
      <div>
        <Brand />
        <form
          className="card login stack"
          onSubmit={(e) => {
            e.preventDefault()
            const form = new FormData(e.currentTarget)
            void authenticate({
              env: String(form.get("environment")),
              token: String(form.get("token")).trim(),
            })
          }}
        >
          <div className="login-art" aria-hidden="true">
            <svg viewBox="0 0 320 96" width="320" height="96" fill="none">
              <path
                d="M88 48H142C182 48 151 18 192 18H231M142 48C182 48 151 78 192 78H231"
                stroke="#a49def"
                strokeWidth="2"
              />
              <path d="M88 48H142C182 48 151 18 192 18H231" stroke="var(--accent)" strokeWidth="2.5" />
              <circle cx="160" cy="42" r="4" fill="var(--accent)" />
              <circle cx="235" cy="18" r="8" fill="var(--accent)" />
              <circle cx="235" cy="78" r="7" fill="white" stroke="#a49def" strokeWidth="2" />
              <rect x="52" y="25" width="46" height="46" rx="12" fill="var(--accent)" />
              <path
                d="M67 60V37c6-6 11 5 17 0v12c-6 5-11-6-17 0"
                stroke="white"
                strokeWidth="2.5"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
            </svg>
          </div>
          <div>
            <h1>Open your workspace</h1>
            <p>Connect product events, audiences and feature releases.</p>
          </div>
          <EnvironmentInput
            initial={
              /^[a-z][a-z0-9-]{0,47}$/.test(requestedEnvironment) ? requestedEnvironment : "production"
            }
          />
          <label>
            Admin token or team token
            <input
              required
              name="token"
              type="password"
              autoComplete="current-password"
              placeholder="Enter your access token"
            />
          </label>
          {error && <Alert>{error}</Alert>}
          <button className="primary" disabled={busy}>
            {busy ? "Connecting…" : "Sign in"}
            <ArrowRight />
          </button>
          <small className="center inline">
            <LockKeyhole />
            Your token is saved for this tab’s session.
          </small>
        </form>
      </div>
    </main>
  )
}

function KeyDialog({ session, close }: { session: Session; close: () => void }) {
  const resource = useResource<{ key: string }>(session, "key")
  const [visible, show] = useState(false)
  const [copied, copy] = useState(false)
  const [error, setError] = useState("")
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
}

function Workspace({
  connection,
  connect,
  logout,
}: {
  connection: Connection
  connect: (next: Connection) => void
  logout: () => void
}) {
  const { session } = connection
  const [access, setAccess] = useState(connection.access)
  const { actor } = access
  const readOnly = actor.role === "viewer" || actor.role === "reviewer"
  const admin = actor.role === "owner" || actor.role === "admin"
  const requiresReview = access.requireApproval || actor.role === "editor"
  const [published, setPublished] = useState(connection.snapshot)
  const [draft, setDraft] = useState(published.config)
  const [page, setPage] = useState<Page>("Feature flags")
  const [action, setAction] = useState<Action>()
  const [editor, setEditor] = useState<{ original?: string; flag: FlagDefinition }>()
  const [notice, setNotice] = useState("")
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const changes = useMemo(() => diff(published.config, draft), [published.config, draft])
  const dirty = changes.length > 0
  const close = () => {
    setError("")
    setAction(undefined)
  }
  const confirmDiscard = () => !dirty || window.confirm("Discard all unpublished changes?")
  useEffect(() => {
    if (!dirty) return
    const handler = (event: BeforeUnloadEvent) => {
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener("beforeunload", handler)
    return () => window.removeEventListener("beforeunload", handler)
  }, [dirty])
  useEffect(() => {
    if (!notice) return
    const timeout = setTimeout(() => setNotice(""), 4500)
    return () => clearTimeout(timeout)
  }, [notice])

  async function switchEnvironment(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (!confirmDiscard()) return
    const target = { ...session, env: String(new FormData(e.currentTarget).get("environment")) }
    setBusy(true)
    try {
      const next = await openEnvironment(target)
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
        <button className="environment" disabled={actor.role !== "owner"} onClick={() => setAction("switch")}>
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
                className={dirty ? "primary" : ""}
                disabled={!dirty}
                onClick={() => setAction("publish")}
              >
                <Upload />
                <span className="full-label">{requiresReview ? "Request approval" : "Review & publish"}</span>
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
            <Simulator key={published.version + String(dirty)} config={draft} published={published.config} />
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
              Open an existing environment or start a new one by entering its name. Each has its own flags and
              SDK key.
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
}

function App() {
  const [connection, setConnection] = useState<Connection>()
  function connect(next: Connection) {
    sessionStorage.setItem(storageKey, JSON.stringify(next.session))
    setConnection(next)
  }
  return connection ? (
    <Workspace
      key={connection.session.env}
      connection={connection}
      connect={connect}
      logout={() => {
        sessionStorage.removeItem(storageKey)
        setConnection(undefined)
      }}
    />
  ) : (
    <SignIn connect={connect} />
  )
}
createRoot(document.getElementById("root")!).render(<App />)
