import { screen } from "./screen"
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
import { request, getResource, type Revision, type Session, type Snapshot } from "./api"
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

export function Changes({ changes }: { changes: ReturnType<typeof diff> }) {
  if (!changes.length) return <p>Identical to the open version.</p>
  return (
    <>
      {changes.some(
        (item) => item.key.startsWith("Flag / ") && (item.after as Flag | undefined)?.browser,
      ) && (
        <Alert>
          Browser access is enabled for one or more changed flags. Their values may be public. Remove any
          sensitive data before publishing.
        </Alert>
      )}
      <div className="card">
        {changes.map((change) => (
          <details key={change.key}>
            <summary>
              <ChevronRight />
              <span>{change.key}</span>
              <span className={`badge ${change.status}`}>{change.status}</span>
            </summary>
            <div className="columns pad">
              {[
                ["Current", change.before],
                ["Proposed", change.after],
              ].map(([label, value]) => (
                <div key={String(label)}>
                  <small>{String(label)}</small>
                  <pre>{pretty(value) ?? "—"}</pre>
                </div>
              ))}
            </div>
          </details>
        ))}
      </div>
    </>
  )
}

export const Review = screen(
  "Review",
  (_: {
    session: Session
    current: Snapshot
    draft: Config
    changes: ReturnType<typeof diff>
    close: () => void
    publish: (next: Snapshot) => void
    requestApproval: boolean
    submitted: () => void
  }) => ({ busy: false, error: "" }),
  (ui, { session, current, draft, changes, close, publish, requestApproval, submitted }) => {
    const [busy, setBusy] = ui.bind("busy")
    const [error, setError] = ui.bind("error")
    return (
      <Modal
        title="Review changes"
        label={`${session.env} · v${current.version}`}
        wide
        close={() => {
          if (!busy) close()
        }}
      >
        <form
          onSubmit={async (e) => {
            e.preventDefault()
            const message = String(new FormData(e.currentTarget).get("message")).trim()
            if (!message) return setError("Describe the change before publishing.")
            setBusy(true)
            try {
              const proposal = { version: current.version, config: draft, message }
              if (requestApproval) {
                await request(session, "reviews", proposal)
                submitted()
              } else {
                publish(await request<Snapshot>(session, "config", proposal))
              }
            } catch (err) {
              setError(errorText(err))
              setBusy(false)
            }
          }}
        >
          <div className="modal-body stack">
            <p>
              Expand a change to compare it with version {current.version}.{" "}
              {requestApproval
                ? "Submission queues this draft for another team member. The published configuration stays active until approval."
                : "Publishing updates all flags and segments together."}
            </p>
            <Changes changes={changes} />
            <label>
              Release message
              <input name="message" required maxLength={256} placeholder="What changed and why?" />
            </label>
            {error && <Alert>{error}</Alert>}
          </div>
          <footer>
            <button type="button" disabled={busy} onClick={close}>
              Cancel
            </button>
            <button className="primary" disabled={busy}>
              <Upload />
              {busy ? "Saving…" : requestApproval ? "Submit for approval" : `Publish to ${session.env}`}
            </button>
          </footer>
        </form>
      </Modal>
    )
  },
)

export const ConfigEditor = screen(
  "ConfigEditor",
  ({
    config,
  }: {
    config: Config
    edit?: () => void
    close?: () => void
    update?: (config: Config) => void
  }) => ({ input: pretty(config), error: "" }),
  (ui, { config, edit, close, update }) => {
    const [input, setInput] = ui.bind("input")
    const [error, setError] = ui.bind("error")
    if (close && update)
      return (
        <Modal title="Edit configuration" label="JSON" wide close={close}>
          <div className="modal-body stack">
            <p>
              Set segments, prerequisites, rules and payloads in one draft. Weights and rollout percentages
              use basis points, with 10,000 equal to 100%.
            </p>
            <textarea
              value={input}
              onChange={(e) => setInput(e.target.value)}
              aria-label="Configuration JSON"
              spellCheck={false}
              rows={22}
            />
            {error && <Alert>{error}</Alert>}
          </div>
          <footer>
            <button onClick={close}>Cancel</button>
            <button
              className="primary"
              onClick={() => {
                try {
                  update(validateConfig(JSON.parse(input)))
                } catch (err) {
                  setError(errorText(err))
                }
              }}
            >
              Save draft
            </button>
          </footer>
        </Modal>
      )
    return (
      <>
        <Heading title="Configuration" subtitle="Manage reusable segments and the complete flag definition.">
          {edit && (
            <button onClick={edit} className="primary">
              <FileCode2 />
              Edit JSON
            </button>
          )}
        </Heading>
        <div className="stack">
          <div className="card">
            <div className="pad inline">
              <BookOpen />
              <h3>Segments</h3>
              <span className="badge">{Object.keys(config.segments).length}</span>
            </div>
            {Object.keys(config.segments).length ? (
              Object.entries(config.segments).map(([key, val]) => (
                <details key={key}>
                  <summary>
                    <ChevronRight />
                    <code>{key}</code>
                  </summary>
                  <pre>{pretty(val)}</pre>
                </details>
              ))
            ) : (
              <p className="pad">
                Add a named condition under <code>segments</code> in the JSON editor to reuse it in targeting.
              </p>
            )}
          </div>
          <div className="card">
            <div className="pad inline">
              <FileCode2 />
              <h3>Workspace JSON</h3>
            </div>
            <pre>{pretty(config)}</pre>
          </div>
        </div>
      </>
    )
  },
)

const Restore = screen(
  "Restore",
  (_: {
    session: Session
    current: Snapshot
    version: number
    close: () => void
    restore?: (config: Config) => void
  }) => {
    const resourceAttempt = 0
    const resourceResult: { data?: Snapshot; error?: string } = {}
    return { resourceAttempt, resourceResult }
  },
  (ui, { session, current, version, close, restore }) => {
    const state = getResource<Snapshot>(ui, session, `history/${version}`)
    const changes = state.data ? diff(current.config, state.data.config) : []
    return (
      <Modal label="Release history" title={`Version ${version}`} wide close={close}>
        <div className="modal-body stack">
          {state.data ? (
            <>
              <p>
                Compare the open version (v{current.version}) with v{version}. Restoring only creates a draft.
              </p>
              <Changes changes={changes} />
              <details>
                <summary>
                  <ChevronRight />
                  View full configuration
                </summary>
                <pre>{pretty(state.data.config)}</pre>
              </details>
            </>
          ) : (
            <ResourceState {...state} />
          )}
        </div>
        <footer>
          <button onClick={close}>Close</button>
          {restore && (
            <button
              className="primary"
              disabled={!changes.length}
              onClick={() => state.data && restore(state.data.config)}
            >
              <RotateCcw />
              Restore as draft
            </button>
          )}
        </footer>
      </Modal>
    )
  },
)

export const History = screen(
  "History",
  (_: { session: Session; current: Snapshot; restore?: (config: Config) => void }) => {
    const resourceAttempt = 0
    const resourceResult: { data?: { history: Revision[] }; error?: string } = {}
    const version = undefined as number | undefined
    return { resourceAttempt, resourceResult, version }
  },
  (ui, { session, current, restore }) => {
    const state = getResource<{ history: Revision[] }>(ui, session, "history")
    const [version, setVersion] = ui.bind("version")
    return (
      <>
        <Heading title="History" subtitle="Inspect past releases or restore a previous configuration." />
        {!state.data ? (
          <ResourceState {...state} />
        ) : state.data.history.length ? (
          <div className="card">
            {state.data.history.map((v) => (
              <button className="list-item" key={v.version} onClick={() => setVersion(v.version)}>
                <span className="badge mono">v{v.version}</span>
                <span className="grow">
                  <strong>{v.message}</strong>
                  <small>
                    {new Date(v.createdAt).toLocaleString()}
                    {v.author && ` · Proposed by ${v.author}`}
                    {v.publisher && ` · Published by ${v.publisher}`}
                  </small>
                </span>
                {v.version === current.version && <span className="badge Added">Open</span>}
                <ArrowRight />
              </button>
            ))}
          </div>
        ) : (
          <div className="card empty">
            <HistoryIcon />
            <h2>No releases yet</h2>
            <p>Published changes will appear here.</p>
          </div>
        )}
        {version !== undefined && (
          <Restore {...{ session, current, version, restore }} close={() => setVersion(undefined)} />
        )}
      </>
    )
  },
)
