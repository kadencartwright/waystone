import { screen } from "./screen"
import { ArrowRight, Check, ClipboardList, Copy, RefreshCcw, ShieldCheck, UsersRound } from "./icons"
import { request, getResource, type Access, type Session, type Snapshot } from "./api"
import { Changes, diff } from "./releases"
import { Alert, Heading, Modal, ResourceState, errorText, pretty, count } from "./ui"
import type { RolloutEvidence } from "../worker/governance.js"
import { metricsFor } from "../core/measurement.js"
import { MetricReport } from "./experiments"
import "./governance.css"

type Member = Access["actor"] & { createdAt: string }
type Review = {
  id: string
  author: string
  authorId: string
  message: string
  version: number
  state: "pending" | "superseded" | "approved" | "rejected" | "cancelled"
  createdAt: string
  decidedBy?: string
  decidedAt?: string
  comment?: string
  evidence?: RolloutEvidence
  approvalEvidence?: RolloutEvidence
}
type Props = {
  session: Session
  access: Access
  setAccess: (access: Access) => void
  published: Snapshot
  dirty: boolean
  acceptRelease: (release: Snapshot) => void
}

const time = (value: string) => new Date(value).toLocaleString()

function Evidence({ evidence, heading }: { evidence: RolloutEvidence; heading: string }) {
  const { experiment, report } = evidence
  return (
    <section className="card pad stack">
      <div>
        <h3>
          {heading} · {experiment.id}
        </h3>
        <small>
          {time(evidence.evaluatedAt)} · {evidence.flag} · v{evidence.version} ·{" "}
          {report.inference === "bayesian" ? "Bayesian" : "Sequential"}
        </small>
      </div>
      <p>
        {evidence.action === "ship"
          ? `${evidence.variant} cleared the primary target and all configured guardrails.`
          : `Every challenger was rejected. Eligible traffic returns to ${evidence.variant}.`}
      </p>
      <small>
        {count(report.total)} completed windows · {count(evidence.pending)} pending · Allocation p ={" "}
        {report.srm.pValue.toPrecision(4)}
      </small>
      <details>
        <summary>Decision and intervals by variant</summary>
        {report.arms.map((arm) => (
          <p key={arm.variant}>
            <strong>{arm.variant}</strong> · {count(arm.n)} units · {arm.decision}. {arm.reasons.join(" ")}
          </p>
        ))}
        {report.activations?.map((a) => (
          <small key={a.variant}>
            {a.variant} · {count(a.activated)} activated out of {count(a.exposed)} exposed ·{" "}
            {count(a.expired)} expired
          </small>
        ))}
        {metricsFor(experiment).map((metric, index) => (
          <MetricReport key={metric.key} metric={metric} index={index} report={report} />
        ))}
      </details>
    </section>
  )
}

const Token = screen(
  "Token",
  (_: { token: string; close: () => void }) => ({ copied: false, error: "" }),
  (ui, { token, close }) => {
    const [copied, setCopied] = ui.bind("copied")
    const [error, setError] = ui.bind("error")
    return (
      <Modal title="Save the team token" close={close}>
        <div className="modal-body stack">
          <p>
            This token appears once. Deliver it privately to the named member. Revoke and replace the token if
            it is lost.
          </p>
          <input
            readOnly
            className="mono"
            aria-label="New team token"
            value={token}
            onFocus={(e) => e.target.select()}
          />
          {error && <Alert>{error}</Alert>}
        </div>
        <footer>
          <button
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(token)
                setCopied(true)
                setError("")
              } catch {
                setError("Select the token and copy it manually.")
              }
            }}
          >
            {copied ? <Check /> : <Copy />}
            {copied ? "Copied" : "Copy token"}
          </button>
          <button className="primary" onClick={close}>
            Done
          </button>
        </footer>
      </Modal>
    )
  },
)

const roles = [
  ["viewer", "Viewer", "View configuration, history, analytics and reports."],
  ["editor", "Editor", "Draft changes and submit them for approval."],
  ["reviewer", "Reviewer", "Review requests and approve or reject changes submitted by another person."],
  [
    "admin",
    "Admin",
    "Manage integrations and SDK keys. Submit or approve releases and publish directly when policy allows.",
  ],
] as const

const Members = screen(
  "Members",
  (_: { session: Session }) => {
    const resourceAttempt = 0
    const resourceResult: { data?: { members: Member[] }; error?: string } = {}
    const role = "viewer"
    const name = ""
    const token = ""
    const error = ""
    const busy = false
    return { resourceAttempt, resourceResult, role, name, token, error, busy }
  },
  (ui, { session }) => {
    const list = getResource<{ members: Member[] }>(ui, session, "members")
    const [role, selectRole] = ui.bind("role")
    const [name, setName] = ui.bind("name")
    const [token, setToken] = ui.bind("token")
    const [error, setError] = ui.bind("error")
    const [busy, setBusy] = ui.bind("busy")
    async function change(member?: Member) {
      if (member && !window.confirm(`Revoke ${member.name}’s token and cancel their pending proposals?`))
        return
      setError("")
      setBusy(true)
      try {
        if (member) await request(session, "members/" + member.id, { revoke: true })
        else {
          const response = await request<{ token: string }>(session, "members", { name, role })
          setToken(response.token)
          setName("")
          selectRole("viewer")
        }
        list.retry()
      } catch (err) {
        setError(errorText(err))
      } finally {
        setBusy(false)
      }
    }
    return (
      <section className="card stack pad governance-team">
        <h3>Team access</h3>
        <p>
          Issue one token per person, scoped to <strong>{session.env}</strong>. To change roles, revoke the
          existing token and issue another.
        </p>
        <form
          className="inline bottom"
          onSubmit={(e) => {
            e.preventDefault()
            void change()
          }}
        >
          <label className="grow">
            Member name
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
              maxLength={80}
              placeholder="Teammate or service name"
            />
          </label>
          <label>
            Role
            <select aria-label="Role" value={role} onChange={(e) => selectRole(e.target.value)}>
              {roles.map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <button className="primary" disabled={busy || !name.trim()}>
            Issue token
          </button>
        </form>
        <small>{roles.find(([key]) => key === role)?.[2]}</small>
        {error && <Alert>{error}</Alert>}
        {!list.data ? (
          <ResourceState {...list} />
        ) : !list.data.members.length ? (
          <p>No active team tokens.</p>
        ) : (
          list.data.members.map((member) => (
            <div className="between" key={member.id}>
              <div className="grow">
                <strong>{member.name}</strong>
                <small>
                  {member.role} · Issued {time(member.createdAt)}
                </small>
              </div>
              <button disabled={busy} className="danger" onClick={() => void change(member)}>
                Revoke
              </button>
            </div>
          ))
        )}
        {token && <Token token={token} close={() => setToken("")} />}
      </section>
    )
  },
)

const Team = screen(
  "Team",
  (_: Props) => ({ error: "", busy: false }),
  (ui, { session, access, setAccess }) => {
    const owner = access.actor.role === "owner"
    const [error, setError] = ui.bind("error")
    const [busy, setBusy] = ui.bind("busy")
    async function toggle() {
      const requireApproval = !access.requireApproval
      if (
        !requireApproval &&
        !window.confirm(`Allow direct publishing by admins and the owner in ${session.env}?`)
      )
        return
      setError("")
      setBusy(true)
      try {
        await request(session, "policy", { requireApproval })
        setAccess({ ...access, requireApproval })
      } catch (err) {
        setError(errorText(err))
      } finally {
        setBusy(false)
      }
    }
    return (
      <>
        <section className="card pad stack">
          <div className="between">
            <h3>Release policy</h3>
            <span className={access.requireApproval ? "badge Modified" : "badge"}>
              {access.requireApproval ? "Approval required" : "Direct publishing"}
            </span>
          </div>
          <p>
            Editors always submit changes for review. Requiring approval also blocks direct publishing by the
            owner and admins. Another reviewer, admin or owner must approve each proposal.
          </p>
          {owner ? (
            <button className="start" onClick={toggle} disabled={busy}>
              <ShieldCheck />
              {access.requireApproval ? "Allow direct publishing" : "Require approval"}
            </button>
          ) : (
            <small>Only the deployment owner can change policy and issue or revoke team tokens.</small>
          )}
          {error && <Alert>{error}</Alert>}
        </section>
        {owner && <Members session={session} />}
      </>
    )
  },
)

type AuditRow = {
  id: number
  actor: string
  actorId: string
  role: string
  action: string
  detail: string
  createdAt: string
}
const AuditLog = screen(
  "AuditLog",
  (_: { session: Session }) => {
    const cursors = [] as number[]
    const resourceAttempt = 0
    const resourceResult: { data?: { entries: AuditRow[]; before: number | null }; error?: string } = {}
    return { cursors, resourceAttempt, resourceResult }
  },
  (ui, { session }) => {
    const [cursors, setCursors] = ui.bind("cursors")
    const current = cursors.at(-1)
    const state = getResource<{ entries: AuditRow[]; before: number | null }>(
      ui,
      session,
      current ? "audit?before=" + current : "audit",
    )
    const older = state.data?.before
    return (
      <section className="card">
        <div className="pad between">
          <h3>Audit log</h3>
          <button onClick={state.retry}>
            <RefreshCcw />
            Refresh
          </button>
        </div>
        {state.data ? (
          state.data.entries.length ? (
            <div className="table-wrap audit-table">
              <table>
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Actor</th>
                    <th>Action</th>
                    <th>Details</th>
                  </tr>
                </thead>
                <tbody>
                  {state.data.entries.map((row) => (
                    <tr key={row.id}>
                      <td>{time(row.createdAt)}</td>
                      <td title={row.actorId}>
                        <strong>{row.actor}</strong>
                        <small>{row.role}</small>
                      </td>
                      <td>
                        <code>{row.action}</code>
                      </td>
                      <td>{row.detail}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="pad">No management actions recorded yet.</p>
          )
        ) : (
          <div className="pad">
            <ResourceState {...state} />
          </div>
        )}
        {(current || older) && (
          <div className="pad between">
            <button disabled={!current} onClick={() => setCursors(cursors.slice(0, -1))}>
              Newer
            </button>
            <button disabled={!older} onClick={() => older && setCursors([...cursors, older])}>
              Older
            </button>
          </div>
        )}
      </section>
    )
  },
)

const ReviewDialog = screen(
  "ReviewDialog",
  (_: Props & { id: string; close: () => void }) => {
    const resourceAttempt = 0
    const resourceResult: { data?: Review & Snapshot; error?: string } = {}
    const busy = false
    const error = ""
    const comment = ""
    return { resourceAttempt, resourceResult, busy, error, comment }
  },
  (ui, { session, access, published, dirty, acceptRelease, id, close }) => {
    const resource = getResource<Review & Snapshot>(ui, session, "reviews/" + id)
    const [busy, setBusy] = ui.bind("busy")
    const [error, setError] = ui.bind("error")
    const [comment, setComment] = ui.bind("comment")
    const review = resource.data
    const author = review?.authorId === access.actor.id
    const canReview = !author && ["owner", "reviewer", "admin"].includes(access.actor.role)
    const pending = review?.state === "pending"
    async function decide(decision: "approve" | "reject" | "cancel") {
      setBusy(true)
      setError("")
      try {
        const next = await request<Snapshot>(session, "reviews/" + id, { decision, comment })
        if (decision === "approve") acceptRelease(next)
        close()
      } catch (err) {
        setError(errorText(err))
        setBusy(false)
      }
    }
    return (
      <Modal
        title="Review request"
        wide
        label={session.env}
        close={() => {
          if (!busy) close()
        }}
      >
        <div className="modal-body stack">
          {review ? (
            <>
              <div>
                <h3>{review.message}</h3>
                <small>
                  {review.author} · {time(review.createdAt)} · Based on v{review.version}
                </small>
              </div>
              {pending && review.version !== published.version && (
                <p>This proposal starts from another release. Reload the workspace before approving.</p>
              )}
              {review.evidence && <Evidence heading="Evidence at submission" evidence={review.evidence} />}
              {pending && review.evidence && (
                <small>
                  Approval rechecks the current report. A change in eligibility blocks publication.
                </small>
              )}
              {review.approvalEvidence && (
                <Evidence heading="Evidence at approval" evidence={review.approvalEvidence} />
              )}
              <p>Comparing the proposal with the open release v{published.version}.</p>
              <Changes changes={diff(published.config, review.config)} />
              <details>
                <summary>Full proposal</summary>
                <pre>{pretty(review.config)}</pre>
              </details>
              {!pending && (
                <p>
                  Request {review.state}
                  {review.decidedBy && " by " + review.decidedBy}
                  {review.decidedAt && " · " + time(review.decidedAt)}
                </p>
              )}
              {review.comment && <p>{review.comment}</p>}
              {pending && canReview && dirty && (
                <Alert>Resolve your own unpublished changes before approving this request.</Alert>
              )}
              {pending && (canReview || author) && (
                <label>
                  Comment (optional)
                  <textarea
                    rows={2}
                    maxLength={512}
                    value={comment}
                    onChange={(e) => setComment(e.target.value)}
                  />
                </label>
              )}
              {pending && author && <small>A different team member must decide this request.</small>}
              {error && <Alert>{error}</Alert>}
            </>
          ) : (
            <ResourceState {...resource} />
          )}
        </div>
        <footer>
          {pending && author && (
            <button className="danger" disabled={busy} onClick={() => void decide("cancel")}>
              Withdraw request
            </button>
          )}
          {pending && canReview && (
            <button className="danger" disabled={busy} onClick={() => void decide("reject")}>
              Reject
            </button>
          )}
          <button onClick={close} disabled={busy}>
            Close
          </button>
          {pending && canReview && (
            <button
              className="primary"
              disabled={busy || dirty || review.version !== published.version}
              onClick={() => void decide("approve")}
            >
              Approve &amp; publish
            </button>
          )}
        </footer>
      </Modal>
    )
  },
)

const Queue = screen(
  "Queue",
  (props: Props) => {
    const resourceAttempt = 0
    const resourceResult: { data?: { reviews: Review[] }; error?: string } = {}
    const id = ""
    return { resourceAttempt, resourceResult, id }
  },
  (ui, props) => {
    const list = getResource<{ reviews: Review[] }>(ui, props.session, "reviews")
    const [id, setID] = ui.bind("id")
    return (
      <section className="card">
        <div className="pad between">
          <h3>Review requests</h3>
          <button onClick={list.retry}>
            <RefreshCcw />
            Refresh
          </button>
        </div>
        {!list.data ? (
          <div className="pad">
            <ResourceState {...list} />
          </div>
        ) : list.data.reviews.length ? (
          list.data.reviews.map((r) => (
            <button key={r.id} className="list-item" onClick={() => setID(r.id)}>
              <span className="grow">
                <strong>{r.message}</strong>
                <small>
                  {r.author} · Based on v{r.version} · {time(r.createdAt)}
                </small>
              </span>
              <span
                className={`badge ${r.state === "pending" ? "Modified" : r.state === "approved" ? "Added" : r.state === "rejected" ? "Removed" : ""}`}
              >
                {r.state}
              </span>
              <ArrowRight />
            </button>
          ))
        ) : (
          <p className="pad">New proposals will appear here for review.</p>
        )}
        {id && (
          <ReviewDialog
            {...props}
            id={id}
            close={() => {
              setID("")
              list.retry()
            }}
          />
        )}
      </section>
    )
  },
)

export const Governance = screen(
  "Governance",
  (props: Props) => {
    const tab = "Reviews"
    const resourceAttempt = 0
    const resourceResult: { data?: Access; error?: string } = {}
    return { tab, resourceAttempt, resourceResult }
  },
  (ui, props) => {
    const [tab, setTab] = ui.bind("tab")
    const state = getResource<Access>(ui, props.session, "session")
    const { setAccess } = props
    ui.observe(
      "sync-access",
      () => {
        if (state.data) setAccess(state.data)
      },
      [state.data, setAccess],
    )
    return (
      <>
        <Heading
          title="Governance"
          subtitle={`Signed in as ${props.access.actor.name} · ${props.access.actor.role} in ${props.session.env}`}
        />
        <div className="stack governance">
          {state.error && <ResourceState {...state} />}
          <div className="tabs">
            {(
              [
                ["Reviews", ClipboardList],
                ["Team & access", UsersRound],
                ["Audit log", ShieldCheck],
              ] as const
            ).map(([name, Icon]) => (
              <button key={name} aria-pressed={tab === name} onClick={() => setTab(name)}>
                <Icon />
                {name}
              </button>
            ))}
          </div>
          {tab === "Reviews" ? (
            <Queue {...props} />
          ) : tab === "Team & access" ? (
            <Team {...props} />
          ) : (
            <AuditLog session={props.session} />
          )}
        </div>
      </>
    )
  },
)
