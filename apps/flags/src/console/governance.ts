import { group, type UI, type DomEvent, handle } from "./view"
import { Effect } from "effect"
import { copyText, screen } from "./screen"
import { ArrowRight, Check, ClipboardList, Copy, RefreshCcw, ShieldCheck, UsersRound } from "./icons"
import { request, getResource, type Access, type Session, type Snapshot } from "./api"
import { Changes, diff } from "./releases"
import { Alert, Heading, Modal, ResourceState, pretty, count } from "./ui"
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

function Evidence(h: UI, { evidence, heading }: { evidence: RolloutEvidence; heading: string }) {
  const { experiment, report } = evidence
  return h.section.class("card pad stack").children(
    h.div(
      h.h3(heading, " · ", experiment.id),
      h.small(
        time(evidence.evaluatedAt),
        " · ",
        evidence.flag,
        " · v",
        String(evidence.version),
        " ·",
        " ",
        report.inference === "bayesian" ? "Bayesian" : "Sequential",
      ),
    ),
    h.p(
      evidence.action === "ship"
        ? `${evidence.variant} cleared the primary target and all configured guardrails.`
        : `Every challenger was rejected. Eligible traffic returns to ${evidence.variant}.`,
    ),
    h.small(
      count(report.total),
      " completed windows · ",
      count(evidence.pending),
      " pending · Allocation p =",
      " ",
      report.srm.pValue.toPrecision(4),
    ),
    h.details(
      h.summary("Decision and intervals by variant"),
      report.arms.map((arm) =>
        h.p
          .key(arm.variant)
          .children(
            h.strong(arm.variant),
            " · ",
            count(arm.n),
            " units · ",
            arm.decision,
            ". ",
            arm.reasons.join(" "),
          ),
      ),
      report.activations?.map((a) =>
        h.small
          .key(a.variant)
          .children(
            a.variant,
            " · ",
            count(a.activated),
            " activated out of ",
            count(a.exposed),
            " exposed ·",
            " ",
            count(a.expired),
            " expired",
          ),
      ),
      metricsFor(experiment).map((metric, index) =>
        MetricReport(h, { metric, index, report }).key(metric.key),
      ),
    ),
  )
}

const Token = screen(
  "Token",
  (_: { token: string; close: () => void }) => ({ copied: false }),
  (ui, { token, close }) => {
    const [copied, setCopied] = ui.bind("copied")
    const { run, error } = ui.action("copy")
    return (h) => {
      return Modal(h, {
        title: "Save the team token",
        close,
        children: group(
          h.div.class("modal-body stack").children(
            h.p(
              "This token appears once. Deliver it privately to the named member. Revoke and replace the token if it is lost.",
            ),
            h.input
              .attr("readonly", "")
              .class("mono")
              .attr("aria-label", "New team token")
              .value(token)
              .prop("onfocus", (e: DomEvent<HTMLInputElement, globalThis.FocusEvent>) => e.target.select()),
            error && Alert(h, { children: error }),
          ),
          h.footer(
            h.button
              .on(
                "click",
                handle(() =>
                  run(
                    copyText(token, "Select the token and copy it manually.").pipe(
                      Effect.map(() => setCopied(true)),
                    ),
                  ),
                ),
              )
              .children(copied ? Check(h) : Copy(h), copied ? "Copied" : "Copy token"),
            h.button.class("primary").on("click", handle(close)).children("Done"),
          ),
        ),
      })
    }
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
    return { resourceAttempt, resourceResult, role, name, token }
  },
  (ui, { session }) => {
    const list = getResource<{ members: Member[] }>(ui, session, "members")
    const [role, selectRole] = ui.bind("role")
    const [name, setName] = ui.bind("name")
    const [token, setToken] = ui.bind("token")
    const { busy, error, run } = ui.action()
    function change(member?: Member) {
      if (member && !window.confirm(`Revoke ${member.name}’s token and cancel their pending proposals?`))
        return
      run(
        Effect.gen(function* () {
          if (member) yield* request(session, "members/" + member.id, { revoke: true })
          else {
            const response = yield* request<{ token: string }>(session, "members", { name, role })
            setToken(response.token)
            setName("")
            selectRole("viewer")
          }
          list.retry()
        }),
      )
    }
    return (h) => {
      return h.section.class("card stack pad governance-team").children(
        h.h3("Team access"),
        h.p(
          "Issue one token per person, scoped to ",
          h.strong(session.env),
          ". To change roles, revoke the existing token and issue another.",
        ),
        h.form
          .class("inline bottom")
          .prop("onsubmit", (e: DomEvent<HTMLFormElement, globalThis.SubmitEvent>) => {
            e.preventDefault()
            change()
          })
          .children(
            h.label.class("grow").children(
              "Member name",
              h.input
                .value(name)
                .on(
                  "input",
                  handle((e) => setName(e.value)),
                )
                .attr("required", "")
                .attr("maxlength", "80")
                .attr("placeholder", "Teammate or service name"),
            ),
            h.label(
              "Role",
              h.select
                .attr("aria-label", "Role")
                .value(role)
                .on(
                  "change",
                  handle((e) => selectRole(e.value)),
                )
                .children(roles.map(([key, label]) => h.option.attr("value", key).key(key).children(label))),
            ),
            h.button
              .class("primary")
              .disabled(busy || !name.trim())
              .children("Issue token"),
          ),
        h.small(roles.find(([key]) => key === role)?.[2]),
        error && Alert(h, { children: error }),
        !list.data
          ? ResourceState(h, { ...list })
          : !list.data.members.length
            ? h.p("No active team tokens.")
            : list.data.members.map((member) =>
                h.div
                  .class("between")
                  .key(member.id)
                  .children(
                    h.div
                      .class("grow")
                      .children(
                        h.strong(member.name),
                        h.small(member.role, " · Issued ", time(member.createdAt)),
                      ),
                    h.button
                      .disabled(busy)
                      .class("danger")
                      .on(
                        "click",
                        handle(() => change(member)),
                      )
                      .children("Revoke"),
                  ),
              ),
        token && Token(h, { token, close: () => setToken("") }),
      )
    }
  },
)

const Team = screen(
  "Team",
  (_: Props) => ({}),
  (ui, { session, access, setAccess }) => {
    const owner = access.actor.role === "owner"
    const { busy, error, run } = ui.action()
    function toggle() {
      const requireApproval = !access.requireApproval
      if (
        !requireApproval &&
        !window.confirm(`Allow direct publishing by admins and the owner in ${session.env}?`)
      )
        return
      run(
        Effect.gen(function* () {
          yield* request(session, "policy", { requireApproval })
          setAccess({ ...access, requireApproval })
        }),
      )
    }
    return (h) => {
      return group(
        h.section.class("card pad stack").children(
          h.div
            .class("between")
            .children(
              h.h3("Release policy"),
              h.span
                .class(access.requireApproval ? "badge Modified" : "badge")
                .children(access.requireApproval ? "Approval required" : "Direct publishing"),
            ),
          h.p(
            "Editors always submit changes for review. Requiring approval also blocks direct publishing by the owner and admins. Another reviewer, admin or owner must approve each proposal.",
          ),
          owner
            ? h.button
                .class("start")
                .on("click", handle(toggle))
                .disabled(busy)
                .children(
                  ShieldCheck(h),
                  access.requireApproval ? "Allow direct publishing" : "Require approval",
                )
            : h.small("Only the deployment owner can change policy and issue or revoke team tokens."),
          error && Alert(h, { children: error }),
        ),
        owner && Members(h, { session }),
      )
    }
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
    return (h) => {
      return h.section.class("card").children(
        h.div
          .class("pad between")
          .children(
            h.h3("Audit log"),
            h.button.on("click", handle(state.retry)).children(RefreshCcw(h), "Refresh"),
          ),
        state.data
          ? state.data.entries.length
            ? h.div
                .class("table-wrap audit-table")
                .children(
                  h.table(
                    h.thead(h.tr(h.th("Time"), h.th("Actor"), h.th("Action"), h.th("Details"))),
                    h.tbody(
                      state.data.entries.map((row) =>
                        h.tr
                          .key(String(row.id))
                          .children(
                            h.td(time(row.createdAt)),
                            h.td.attr("title", row.actorId).children(h.strong(row.actor), h.small(row.role)),
                            h.td(h.code(row.action)),
                            h.td(row.detail),
                          ),
                      ),
                    ),
                  ),
                )
            : h.p.class("pad").children("No management actions recorded yet.")
          : h.div.class("pad").children(ResourceState(h, { ...state })),
        !!(current || older) &&
          h.div.class("pad between").children(
            h.button
              .disabled(!current)
              .on(
                "click",
                handle(() => setCursors(cursors.slice(0, -1))),
              )
              .children("Newer"),
            h.button
              .disabled(!older)
              .on(
                "click",
                handle(() => older && setCursors([...cursors, older])),
              )
              .children("Older"),
          ),
      )
    }
  },
)

const ReviewDialog = screen(
  "ReviewDialog",
  (_: Props & { id: string; close: () => void }) => {
    const resourceAttempt = 0
    const resourceResult: { data?: Review & Snapshot; error?: string } = {}
    const comment = ""
    return { resourceAttempt, resourceResult, comment }
  },
  (ui, { session, access, published, dirty, acceptRelease, id, close }) => {
    const resource = getResource<Review & Snapshot>(ui, session, "reviews/" + id)
    const { busy, error, run } = ui.action()
    const [comment, setComment] = ui.bind("comment")
    const review = resource.data
    const author = review?.authorId === access.actor.id
    const canReview = !author && ["owner", "reviewer", "admin"].includes(access.actor.role)
    const pending = review?.state === "pending"
    function decide(decision: "approve" | "reject" | "cancel") {
      run(
        Effect.gen(function* () {
          const next = yield* request<Snapshot>(session, "reviews/" + id, { decision, comment })
          if (decision === "approve") acceptRelease(next)
          close()
        }),
      )
    }
    return (h) => {
      return Modal(h, {
        title: "Review request",
        wide: true,
        label: session.env,
        close: () => {
          if (!busy) close()
        },
        children: group(
          h.div.class("modal-body stack").children(
            review
              ? group(
                  h.div(
                    h.h3(review.message),
                    h.small(
                      review.author,
                      " · ",
                      time(review.createdAt),
                      " · Based on v",
                      String(review.version),
                    ),
                  ),
                  pending &&
                    review.version !== published.version &&
                    h.p("This proposal starts from another release. Reload the workspace before approving."),
                  review.evidence &&
                    Evidence(h, { heading: "Evidence at submission", evidence: review.evidence }),
                  pending &&
                    review.evidence &&
                    h.small(
                      "Approval rechecks the current report. A change in eligibility blocks publication.",
                    ),
                  review.approvalEvidence &&
                    Evidence(h, { heading: "Evidence at approval", evidence: review.approvalEvidence }),
                  h.p("Comparing the proposal with the open release v", String(published.version), "."),
                  Changes(h, { changes: diff(published.config, review.config) }),
                  h.details(h.summary("Full proposal"), h.pre(pretty(review.config))),
                  !pending &&
                    h.p(
                      "Request ",
                      review.state,
                      review.decidedBy && " by " + review.decidedBy,
                      review.decidedAt && " · " + time(review.decidedAt),
                    ),
                  review.comment && h.p(review.comment),
                  pending &&
                    canReview &&
                    dirty &&
                    Alert(h, {
                      children: "Resolve your own unpublished changes before approving this request.",
                    }),
                  pending &&
                    (canReview || author) &&
                    h.label(
                      "Comment (optional)",
                      h.textarea
                        .attr("rows", "2")
                        .attr("maxlength", "512")
                        .value(comment)
                        .on(
                          "input",
                          handle((e) => setComment(e.value)),
                        ),
                    ),
                  pending && author && h.small("A different team member must decide this request."),
                  error && Alert(h, { children: error }),
                )
              : ResourceState(h, { ...resource }),
          ),
          h.footer(
            pending &&
              author &&
              h.button
                .class("danger")
                .disabled(busy)
                .on(
                  "click",
                  handle(() => decide("cancel")),
                )
                .children("Withdraw request"),
            pending &&
              canReview &&
              h.button
                .class("danger")
                .disabled(busy)
                .on(
                  "click",
                  handle(() => decide("reject")),
                )
                .children("Reject"),
            h.button.on("click", handle(close)).disabled(busy).children("Close"),
            pending &&
              canReview &&
              h.button
                .class("primary")
                .disabled(busy || dirty || review.version !== published.version)
                .on(
                  "click",
                  handle(() => decide("approve")),
                )
                .children("Approve & publish"),
          ),
        ),
      })
    }
  },
)

const Queue = screen(
  "Queue",
  (_: Props) => {
    const resourceAttempt = 0
    const resourceResult: { data?: { reviews: Review[] }; error?: string } = {}
    const id = ""
    return { resourceAttempt, resourceResult, id }
  },
  (ui, props) => {
    const list = getResource<{ reviews: Review[] }>(ui, props.session, "reviews")
    const [id, setID] = ui.bind("id")
    return (h) => {
      return h.section.class("card").children(
        h.div
          .class("pad between")
          .children(
            h.h3("Review requests"),
            h.button.on("click", handle(list.retry)).children(RefreshCcw(h), "Refresh"),
          ),
        !list.data
          ? h.div.class("pad").children(ResourceState(h, { ...list }))
          : list.data.reviews.length
            ? list.data.reviews.map((r) =>
                h.button
                  .class("list-item")
                  .on(
                    "click",
                    handle(() => setID(r.id)),
                  )
                  .key(r.id)
                  .children(
                    h.span
                      .class("grow")
                      .children(
                        h.strong(r.message),
                        h.small(r.author, " · Based on v", String(r.version), " · ", time(r.createdAt)),
                      ),
                    h.span
                      .class(
                        `badge ${r.state === "pending" ? "Modified" : r.state === "approved" ? "Added" : r.state === "rejected" ? "Removed" : ""}`,
                      )
                      .children(r.state),
                    ArrowRight(h),
                  ),
              )
            : h.p.class("pad").children("New proposals will appear here for review."),
        id &&
          ReviewDialog(h, {
            ...props,
            id,
            close: () => {
              setID("")
              list.retry()
            },
          }),
      )
    }
  },
)

export const Governance = screen(
  "Governance",
  (_: Props) => {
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
    return (h) => {
      return group(
        Heading(h, {
          title: "Governance",
          subtitle: `Signed in as ${props.access.actor.name} · ${props.access.actor.role} in ${props.session.env}`,
        }),
        h.div.class("stack governance").children(
          state.error && ResourceState(h, { ...state }),
          h.div.class("tabs").children(
            (
              [
                ["Reviews", ClipboardList],
                ["Team & access", UsersRound],
                ["Audit log", ShieldCheck],
              ] as const
            ).map(([name, Icon]) =>
              h.button
                .attr("aria-pressed", tab === name ? "true" : "false")
                .on(
                  "click",
                  handle(() => setTab(name)),
                )
                .key(name)
                .children(Icon(h), name),
            ),
          ),
          tab === "Reviews"
            ? Queue(h, { ...props })
            : tab === "Team & access"
              ? Team(h, { ...props })
              : AuditLog(h, { session: props.session }),
        ),
      )
    }
  },
)
