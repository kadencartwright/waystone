import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Redacted, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Access, ConfigSchema, ConsoleApi, RequestError, Session, Snapshot } from "./api"
import { copyText, failureMessage, SelectText } from "./effects"
import { group, type UI } from "./view"
import { ArrowRight, Check, ClipboardList, Copy, RefreshCcw, ShieldCheck, UsersRound } from "./icons"
import { Changes } from "./releases"
import { diff } from "./draft"
import { Alert, Heading, Modal, ResourceState, pretty, count } from "./ui"
import { metricsFor } from "@waystone/core/measurement"
import { MetricReport, Recommendation } from "./experiments"
import "./governance.css"

const sessionArgs = { session: Session }
const reviewArgs = { ...sessionArgs, id: Schema.String }
const GovernanceProps = Schema.Struct({
  ...sessionArgs,
  access: Access,
  published: Snapshot,
  dirty: Schema.Boolean,
})
const Role = Schema.Literals(["admin", "editor", "reviewer", "viewer"])
const Member = Schema.Struct({ id: Schema.String, name: Schema.String, role: Role, createdAt: Schema.String })
const TeamMembers = Schema.Struct({ members: Schema.Array(Member) })
const IssuedToken = Schema.Struct({ token: Schema.String })
const TeamToken = Schema.Redacted(Schema.String, { disallowJsonEncode: true })
const Review = Schema.Struct({
  id: Schema.String,
  author: Schema.String,
  authorId: Schema.String,
  message: Schema.String,
  version: Schema.Int,
  state: Schema.Literals(["pending", "superseded", "approved", "rejected", "cancelled"]),
  createdAt: Schema.String,
  decidedBy: Schema.NullOr(Schema.String),
  decidedAt: Schema.NullOr(Schema.String),
  comment: Schema.NullOr(Schema.String),
})
const RolloutEvidence = Schema.Struct({
  experiment: Recommendation.fields.experiment,
  report: Recommendation.fields.report,
  pending: Recommendation.fields.pending,
  flag: Schema.String,
  version: Schema.Int,
  variant: Schema.String,
  action: Schema.Literals(["ship", "rollback"]),
  evaluatedAt: Schema.String,
})
type RolloutEvidence = typeof RolloutEvidence.Type
const Proposal = Schema.Struct({
  ...Review.fields,
  config: ConfigSchema,
  evidence: Schema.optionalKey(RolloutEvidence),
  approvalEvidence: Schema.optionalKey(RolloutEvidence),
})
const Reviews = Schema.Struct({ reviews: Schema.Array(Review) })
const AuditPage = Schema.Struct({
  entries: Schema.Array(
    Schema.Struct({
      id: Schema.Int,
      actor: Schema.String,
      actorId: Schema.String,
      role: Schema.String,
      action: Schema.String,
      detail: Schema.String,
      createdAt: Schema.String,
    }),
  ),
  before: Schema.NullOr(Schema.Int),
})

class GetAccess extends Query.Service<GetAccess>()("governance/GetAccess", {
  args: sessionArgs,
  success: Access,
  error: RequestError,
  staleTime: 0,
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { read } = yield* ConsoleApi
      return ({ session }) => read(Access)(session, "session")
    }),
  )
}
const RefreshAccess = Command.make("governance/RefreshAccess", { args: sessionArgs }, (args) =>
  GetAccess.invalidate(args).pipe(Effect.as(Component.noop)),
)

class GetMembers extends Query.Service<GetMembers>()("governance/GetMembers", {
  args: sessionArgs,
  success: TeamMembers,
  error: RequestError,
  staleTime: 0,
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { read } = yield* ConsoleApi
      return ({ session }) => read(TeamMembers)(session, "members")
    }),
  )
}
const RefreshMembers = Command.make("governance/RefreshMembers", { args: sessionArgs }, (args) =>
  GetMembers.invalidate(args).pipe(Effect.as(Component.noop)),
)

class GetAuditLog extends Query.Service<GetAuditLog>()("governance/GetAuditLog", {
  args: { ...sessionArgs, before: Schema.NullOr(Schema.Int) },
  success: AuditPage,
  error: RequestError,
  staleTime: 0,
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { read } = yield* ConsoleApi
      return ({ session, before }) => read(AuditPage)(session, before ? "audit?before=" + before : "audit")
    }),
  )
}
const RefreshAuditLog = Command.make(
  "governance/RefreshAuditLog",
  { args: { ...sessionArgs, before: Schema.NullOr(Schema.Int) } },
  (args) => GetAuditLog.invalidate(args).pipe(Effect.as(Component.noop)),
)

class GetReviews extends Query.Service<GetReviews>()("governance/GetReviews", {
  args: sessionArgs,
  success: Reviews,
  error: RequestError,
  staleTime: 0,
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { read } = yield* ConsoleApi
      return ({ session }) => read(Reviews)(session, "reviews")
    }),
  )
}
const RefreshReviews = Command.make("governance/RefreshReviews", { args: sessionArgs }, (args) =>
  GetReviews.invalidate(args).pipe(Effect.as(Component.noop)),
)

class GetProposal extends Query.Service<GetProposal>()("governance/GetProposal", {
  args: reviewArgs,
  success: Proposal,
  error: RequestError,
  staleTime: 0,
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { read } = yield* ConsoleApi
      return ({ session, id }) => read(Proposal)(session, "reviews/" + id)
    }),
  )
}
const RefreshProposal = Command.make("governance/RefreshProposal", { args: reviewArgs }, (args) =>
  GetProposal.invalidate(args).pipe(Effect.as(Component.noop)),
)

const time = (value: string) => new Date(value).toLocaleString()

function Evidence<M>(h: UI<M>, { evidence, heading }: { evidence: RolloutEvidence; heading: string }) {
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

const TokenMessage = UiSchema.TaggedEnum({
  RequestedClose: {},
  ClickedCopy: {},
  SucceededCopyToken: {},
  FailedCopyToken: { reason: Schema.String },
})
const TokenEvents = UiSchema.TaggedEnum({ RequestedClose: {} })
const CopyToken = Command.make("governance/CopyToken", { args: { token: TeamToken } }, ({ token }) =>
  copyText(Redacted.value(token), "Select the token and copy it manually.").pipe(
    Effect.matchCause({
      onSuccess: () => TokenMessage.SucceededCopyToken(),
      onFailure: (cause) => TokenMessage.FailedCopyToken({ reason: failureMessage(cause) }),
    }),
  ),
)
const Token = Html.component({
  name: "Token",
  props: Schema.Struct({ token: TeamToken }),
  model: Schema.Struct({ copied: Schema.Boolean, error: Schema.String }),
  message: TokenMessage,
  events: TokenEvents,
  restore: false,
}).make({
  init: () => ({ copied: false, error: "" }),
  update: {
    RequestedClose: ($) => $.emit(TokenEvents.RequestedClose()),
    ClickedCopy: ($) => $.run(CopyToken.make($.props)),
    SucceededCopyToken: ($) => $.evolve({ copied: true, error: "" }),
    FailedCopyToken: ($, { reason }) => $.evolve({ copied: false, error: reason }),
  },
  view: (h, { copied, error }) => {
    const close = TokenMessage.RequestedClose()
    return Modal(h, {
      title: "Save the team token",
      close,
      children: group(
        h.div
          .class("modal-body stack")
          .children(
            h.p(
              "This token appears once. Deliver it privately to the named member. Revoke and replace the token if it is lost.",
            ),
            h.input
              .attr("readonly", "")
              .class("mono")
              .attr("aria-label", "New team token")
              .value(Redacted.value(h.props.token))
              .onMount(SelectText()),
            error && Alert(h, { children: error }),
          ),
        h.footer(
          h.button
            .on("click", TokenMessage.ClickedCopy())
            .children(copied ? Check(h) : Copy(h), copied ? "Copied" : "Copy token"),
          h.button.class("primary").on("click", close).children("Done"),
        ),
      ),
    })
  },
})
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

const MembersMessage = UiSchema.TaggedEnum({
  UpdatedName: { value: Schema.String },
  SelectedRole: { value: Schema.String },
  SubmittedMember: {},
  ClickedRevoke: { member: Member },
  RequestedCloseToken: {},
  ClickedRetry: {},
  SucceededIssueToken: { token: TeamToken },
  FailedIssueToken: { reason: Schema.String },
  CancelledRevokeToken: {},
  SucceededRevokeToken: {},
  FailedRevokeToken: { reason: Schema.String },
})

class IssueToken extends Command.Service<IssueToken>()("governance/IssueToken", {
  args: { ...sessionArgs, role: Role, name: Schema.String },
  success: MembersMessage,
  mode: "queue",
  invalidates: ({ session }) => [GetMembers.entry({ session })],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { read } = yield* ConsoleApi
      return ({ session, role, name }) =>
        read(IssuedToken)(session, "members", { name, role }).pipe(
          Effect.map(({ token }) => MembersMessage.SucceededIssueToken({ token: Redacted.make(token) })),
          Effect.catchCause((cause) =>
            Effect.succeed(MembersMessage.FailedIssueToken({ reason: failureMessage(cause) })),
          ),
        )
    }),
  )
}
class RevokeToken extends Command.Service<RevokeToken>()("governance/RevokeToken", {
  args: { ...sessionArgs, member: Member },
  success: MembersMessage,
  mode: "queue",
  invalidates: ({ session }) => [GetMembers.entry({ session }), GetReviews.entry({ session })],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { request } = yield* ConsoleApi
      return ({ session, member }) =>
        Effect.gen(function* () {
          if (!window.confirm("Revoke " + member.name + "’s token and cancel their pending proposals?"))
            return MembersMessage.CancelledRevokeToken()
          yield* request(session, "members/" + member.id, { revoke: true })
          return MembersMessage.SucceededRevokeToken()
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.succeed(MembersMessage.FailedRevokeToken({ reason: failureMessage(cause) })),
          ),
        )
    }),
  )
}

const Members = Html.component({
  name: "Members",
  props: Schema.Struct(sessionArgs),
  model: Schema.Struct({
    name: Schema.String,
    role: Role,
    token: Schema.NullOr(TeamToken),
    error: Schema.String,
  }),
  message: MembersMessage,
  restore: false,
  queries: { members: { query: GetMembers, args: ({ props }) => props, restore: false } },
})
  .make({
    init: () => ({ name: "", role: "viewer" as const, token: null, error: "" }),
    update: {
      UpdatedName: ($, { value }) => $.evolve({ name: value }),
      SelectedRole: ($, { value }) => (Schema.is(Role)(value) ? $.evolve({ role: value }) : $.model),
      SubmittedMember: ($) =>
        $.evolve({ error: "" }).run(
          IssueToken.make({ session: $.props.session, name: $.model.name, role: $.model.role }),
        ),
      ClickedRevoke: ($, { member }) =>
        $.evolve({ error: "" }).run(RevokeToken.make({ session: $.props.session, member })),
      RequestedCloseToken: ($) => $.evolve({ token: null }),
      ClickedRetry: ($) => $.run(RefreshMembers.make($.props)),
      SucceededIssueToken: ($, { token }) => $.evolve({ token, name: "", role: "viewer" }),
      FailedIssueToken: ($, { reason }) => $.evolve({ error: reason }),
      CancelledRevokeToken: ($) => $.model,
      SucceededRevokeToken: ($) => $.evolve({ error: "" }),
      FailedRevokeToken: ($, { reason }) => $.evolve({ error: reason }),
    },
    view: (h, { name, role, token, error }) => {
      const { session } = h.props
      const { members } = h.queries
      const busy = h.isRunning(IssueToken) || h.isRunning(RevokeToken)
      return h.section.class("card stack pad governance-team").children(
        h.h3("Team access"),
        h.p(
          "Issue one token per person, scoped to ",
          h.strong(session.env),
          ". To change roles, revoke the existing token and issue another.",
        ),
        h.form
          .class("inline bottom")
          .on("submit", MembersMessage.SubmittedMember())
          .children(
            h.label.class("grow").children(
              "Member name",
              h.input
                .disabled(busy)
                .value(name)
                .on("input", ({ value }) => MembersMessage.UpdatedName({ value }))
                .attr("required", "")
                .attr("maxlength", "80")
                .attr("placeholder", "Teammate or service name"),
            ),
            h.label(
              "Role",
              h.select
                .attr("aria-label", "Role")
                .disabled(busy)
                .value(role)
                .on("change", ({ value }) => MembersMessage.SelectedRole({ value }))
                .children(roles.map(([key, label]) => h.option.attr("value", key).key(key).children(label))),
            ),
            h.button
              .class("primary")
              .disabled(busy || !name.trim())
              .children("Issue token"),
          ),
        h.small(roles.find(([key]) => key === role)?.[2]),
        error && Alert(h, { children: error }),
        !AsyncResult.isSuccess(members)
          ? ResourceState(h, {
              retry: MembersMessage.ClickedRetry(),
              error: AsyncResult.isFailure(members) ? failureMessage(members.cause) : undefined,
            })
          : !members.value.members.length
            ? h.p("No active team tokens.")
            : members.value.members.map((member) =>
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
                      .on("click", MembersMessage.ClickedRevoke({ member }))
                      .children("Revoke"),
                  ),
              ),
        token &&
          Token(h, {
            props: { token },
            onEmit: { RequestedClose: () => MembersMessage.RequestedCloseToken() },
          }),
      )
    },
  })
  .pipe(Component.provide([GetMembers.layer, IssueToken.layer, RevokeToken.layer]))

const TeamMessage = UiSchema.TaggedEnum({
  ClickedTogglePolicy: {},
  CancelledChangePolicy: {},
  SucceededChangePolicy: { requireApproval: Schema.Boolean },
  FailedChangePolicy: { reason: Schema.String },
})
const TeamEvents = UiSchema.TaggedEnum({ ChangedAccess: { access: Access } })
class ChangePolicy extends Command.Service<ChangePolicy>()("governance/ChangePolicy", {
  args: { ...sessionArgs, requireApproval: Schema.Boolean },
  success: TeamMessage,
  mode: "queue",
  invalidates: ({ session }) => [GetAccess.entry({ session })],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { request } = yield* ConsoleApi
      return ({ session, requireApproval }) =>
        Effect.gen(function* () {
          if (
            !requireApproval &&
            !window.confirm("Allow direct publishing by admins and the owner in " + session.env + "?")
          )
            return TeamMessage.CancelledChangePolicy()
          yield* request(session, "policy", { requireApproval })
          return TeamMessage.SucceededChangePolicy({ requireApproval })
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.succeed(TeamMessage.FailedChangePolicy({ reason: failureMessage(cause) })),
          ),
        )
    }),
  )
}
const Team = Html.component({
  name: "Team",
  props: Schema.Struct({ ...sessionArgs, access: Access }),
  model: Schema.Struct({ error: Schema.String }),
  message: TeamMessage,
  events: TeamEvents,
})
  .make({
    init: () => ({ error: "" }),
    update: {
      ClickedTogglePolicy: ($) =>
        $.evolve({ error: "" }).run(
          ChangePolicy.make({ session: $.props.session, requireApproval: !$.props.access.requireApproval }),
        ),
      CancelledChangePolicy: ($) => $.model,
      SucceededChangePolicy: ($, { requireApproval }) =>
        $.emit(TeamEvents.ChangedAccess({ access: { ...$.props.access, requireApproval } })),
      FailedChangePolicy: ($, { reason }) => $.evolve({ error: reason }),
    },
    view: (h, { error }) => {
      const { session, access } = h.props
      const owner = access.actor.role === "owner"
      const busy = h.isRunning(ChangePolicy)
      return h.div.class("view-fragment").children(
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
                .on("click", TeamMessage.ClickedTogglePolicy())
                .disabled(busy)
                .children(
                  ShieldCheck(h),
                  access.requireApproval ? "Allow direct publishing" : "Require approval",
                )
            : h.small("Only the deployment owner can change policy and issue or revoke team tokens."),
          error && Alert(h, { children: error }),
        ),
        owner && Members(h, { props: { session } }),
      )
    },
  })
  .pipe(Component.provide([ChangePolicy.layer]))

const AuditLogMessage = UiSchema.TaggedEnum({ ClickedRefresh: {}, ClickedNewer: {}, ClickedOlder: {} })
const AuditLog = Html.component({
  name: "AuditLog",
  props: Schema.Struct(sessionArgs),
  model: Schema.Struct({ cursors: Schema.Array(Schema.Int) }),
  message: AuditLogMessage,
  queries: {
    page: {
      query: GetAuditLog,
      args: ({ props, model }) => ({ session: props.session, before: model.cursors.at(-1) ?? null }),
      dropPrevious: true,
      restore: false,
    },
  },
})
  .make({
    init: () => ({ cursors: [] }),
    update: {
      ClickedRefresh: ($) =>
        $.run(RefreshAuditLog.make({ session: $.props.session, before: $.model.cursors.at(-1) ?? null })),
      ClickedNewer: ($) => $.evolve({ cursors: (cursors) => cursors.slice(0, -1) }),
      ClickedOlder: ($) => {
        const page = $.queries.page
        const before = AsyncResult.isSuccess(page) && page.value.before
        return before ? $.evolve({ cursors: (cursors) => [...cursors, before] }) : $.model
      },
    },
    view: (h, { cursors }) => {
      const { page } = h.queries
      const current = cursors.at(-1)
      const data = AsyncResult.isSuccess(page) ? page.value : undefined
      const older = data?.before
      const retry = AuditLogMessage.ClickedRefresh()
      return h.section.class("card").children(
        h.div
          .class("pad between")
          .children(h.h3("Audit log"), h.button.on("click", retry).children(RefreshCcw(h), "Refresh")),
        data
          ? data.entries.length
            ? h.div
                .class("table-wrap audit-table")
                .children(
                  h.table(
                    h.thead(h.tr(h.th("Time"), h.th("Actor"), h.th("Action"), h.th("Details"))),
                    h.tbody(
                      data.entries.map((row) =>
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
          : h.div.class("pad").children(
              ResourceState(h, {
                retry: retry,
                error: AsyncResult.isFailure(page) ? failureMessage(page.cause) : undefined,
              }),
            ),
        !!(current || older) &&
          h.div
            .class("pad between")
            .children(
              h.button.disabled(!current).on("click", AuditLogMessage.ClickedNewer()).children("Newer"),
              h.button.disabled(!older).on("click", AuditLogMessage.ClickedOlder()).children("Older"),
            ),
      )
    },
  })
  .pipe(Component.provide([GetAuditLog.layer]))

const QueueMessage = UiSchema.TaggedEnum({
  ClickedRefresh: {},
  ClickedRequest: { id: Schema.String },
  RequestedClose: {},
  ClickedRetryProposal: {},
  UpdatedComment: { value: Schema.String },
  ClickedApprove: {},
  ClickedReject: {},
  ClickedWithdraw: {},
  SucceededDecideReview: { snapshot: Schema.NullOr(Snapshot) },
  FailedDecideReview: { reason: Schema.String },
})
const QueueEvents = UiSchema.TaggedEnum({ Published: { snapshot: Snapshot } })
const Decision = Schema.Literals(["approve", "reject", "cancel"])

class DecideReview extends Command.Service<DecideReview>()("governance/DecideReview", {
  args: { ...reviewArgs, decision: Decision, comment: Schema.String },
  success: QueueMessage,
  invalidates: ({ session, id }) => [GetReviews.entry({ session }), GetProposal.entry({ session, id })],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { read, request } = yield* ConsoleApi
      return ({ session, id, decision, comment }) =>
        Effect.gen(function* () {
          const path = "reviews/" + id
          if (decision !== "approve") {
            yield* request(session, path, { decision, comment })
            return QueueMessage.SucceededDecideReview({ snapshot: null })
          }
          const snapshot = yield* read(Snapshot)(session, path, { decision, comment })
          return QueueMessage.SucceededDecideReview({ snapshot })
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.succeed(QueueMessage.FailedDecideReview({ reason: failureMessage(cause) })),
          ),
        )
    }),
  )
}
const QueueDef = Html.component({
  name: "Queue",
  props: GovernanceProps,
  model: Schema.Struct({
    id: Schema.String,
    comment: Schema.String,
    busy: Schema.Boolean,
    error: Schema.String,
  }),
  message: QueueMessage,
  events: QueueEvents,
  queries: {
    list: { query: GetReviews, args: ({ props }) => ({ session: props.session }) },
    proposal: {
      query: GetProposal,
      args: ({ props, model }) => (model.id ? { session: props.session, id: model.id } : undefined),
      dropPrevious: true,
      restore: false,
    },
  },
})

const reviewDialog = QueueDef.fragment((h, model: { comment: string; busy: boolean; error: string }) => {
  const { session, access, published, dirty } = h.props
  const { busy, error, comment } = model
  const { proposal } = h.queries
  const review = AsyncResult.isSuccess(proposal) ? proposal.value : undefined
  const author = review?.authorId === access.actor.id
  const canReview = !author && ["owner", "reviewer", "admin"].includes(access.actor.role)
  const pending = review?.state === "pending"
  const close = QueueMessage.RequestedClose()
  return Modal(h, {
    title: "Review request",
    wide: true,
    label: session.env,
    close,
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
                h.small("Approval rechecks the current report. A change in eligibility blocks publication."),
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
                    .disabled(busy)
                    .value(comment)
                    .on("input", ({ value }) => QueueMessage.UpdatedComment({ value })),
                ),
              pending && author && h.small("A different team member must decide this request."),
              error && Alert(h, { children: error }),
            )
          : ResourceState(h, {
              retry: QueueMessage.ClickedRetryProposal(),
              error: AsyncResult.isFailure(proposal) ? failureMessage(proposal.cause) : undefined,
            }),
      ),
      h.footer(
        pending &&
          author &&
          h.button
            .class("danger")
            .disabled(busy)
            .on("click", QueueMessage.ClickedWithdraw())
            .children("Withdraw request"),
        pending &&
          canReview &&
          h.button
            .class("danger")
            .disabled(busy)
            .on("click", QueueMessage.ClickedReject())
            .children("Reject"),
        h.button.on("click", close).disabled(busy).children("Close"),
        pending &&
          canReview &&
          h.button
            .class("primary")
            .disabled(busy || dirty || review.version !== published.version)
            .on("click", QueueMessage.ClickedApprove())
            .children("Approve & publish"),
      ),
    ),
  })
})

const emptyQueue = { id: "", comment: "", busy: false, error: "" }
const Queue = QueueDef.make({
  init: () => emptyQueue,
  update: ($, message) => {
    const { session, dirty, published, access } = $.props
    const { id, busy, comment } = $.model
    const decide = (decision: typeof Decision.Type) => {
      const { proposal } = $.queries
      if (busy || !AsyncResult.isSuccess(proposal)) return $.model
      const review = proposal.value
      if (review.id !== id || review.state !== "pending") return $.model
      if (decision === "approve" && (dirty || review.version !== published.version)) return $.model
      const own = review.authorId === access.actor.id
      if (decision === "cancel" ? !own : own || !["owner", "reviewer", "admin"].includes(access.actor.role))
        return $.model
      return $.evolve({ busy: true, error: "" }).run(DecideReview.make({ session, id, decision, comment }))
    }
    return QueueMessage.match(message, {
      ClickedRefresh: () => $.run(RefreshReviews.make({ session })),
      ClickedRequest: ({ id }) => $.set({ ...emptyQueue, id }),
      RequestedClose: () => (busy ? $.model : $.set(emptyQueue).run(RefreshReviews.make({ session }))),
      ClickedRetryProposal: () => $.run(RefreshProposal.make({ session, id })),
      UpdatedComment: ({ value }) => $.evolve({ comment: value }),
      ClickedApprove: () => decide("approve"),
      ClickedReject: () => decide("reject"),
      ClickedWithdraw: () => decide("cancel"),
      SucceededDecideReview: ({ snapshot }) =>
        snapshot ? $.set(emptyQueue).emit(QueueEvents.Published({ snapshot })) : emptyQueue,
      FailedDecideReview: ({ reason }) => $.evolve({ busy: false, error: reason }),
    })
  },
  view: (h, model) => {
    const { list } = h.queries
    const retry = QueueMessage.ClickedRefresh()
    return h.section.class("card").children(
      h.div
        .class("pad between")
        .children(h.h3("Review requests"), h.button.on("click", retry).children(RefreshCcw(h), "Refresh")),
      !AsyncResult.isSuccess(list)
        ? h.div.class("pad").children(
            ResourceState(h, {
              retry: retry,
              error: AsyncResult.isFailure(list) ? failureMessage(list.cause) : undefined,
            }),
          )
        : list.value.reviews.length
          ? list.value.reviews.map((r) =>
              h.button
                .class("list-item")
                .on("click", QueueMessage.ClickedRequest({ id: r.id }))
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

      model.id && reviewDialog(h, model),
    )
  },
}).pipe(Component.provide([GetReviews.layer, GetProposal.layer, DecideReview.layer]))

const Tab = Schema.Literals(["Reviews", "Team & access", "Audit log"])
const GovernanceMessage = UiSchema.TaggedEnum({
  ClickedTab: { name: Tab },
  ClickedRetry: {},
  ReceivedAccess: { access: Access },
  ChangedTeamAccess: { access: Access },
  PublishedQueueRelease: { snapshot: Snapshot },
})
const GovernanceEvents = UiSchema.TaggedEnum({
  ChangedAccess: { access: Access },
  Published: { snapshot: Snapshot },
})

export const Governance = Html.component({
  name: "Governance",
  props: GovernanceProps,
  model: Schema.Struct({ tab: Tab }),
  message: GovernanceMessage,
  events: GovernanceEvents,
  queries: {
    session: {
      query: GetAccess,
      args: ({ props }) => ({ session: props.session }),
      onChange: (result) =>
        AsyncResult.isSuccess(result) && !result.waiting
          ? GovernanceMessage.ReceivedAccess({ access: result.value })
          : undefined,
    },
  },
})
  .make({
    init: () => ({ tab: "Reviews" as const }),
    update: {
      ClickedTab: ($, { name }) => $.evolve({ tab: name }),
      ClickedRetry: ($) => $.run(RefreshAccess.make({ session: $.props.session })),
      ReceivedAccess: ($, { access }) => $.emit(GovernanceEvents.ChangedAccess({ access })),
      ChangedTeamAccess: ($, { access }) => $.emit(GovernanceEvents.ChangedAccess({ access })),
      PublishedQueueRelease: ($, { snapshot }) => $.emit(GovernanceEvents.Published({ snapshot })),
    },
    view: (h, { tab }) => {
      const { props } = h
      const state = h.queries.session
      return h.div.class("view-fragment").children(
        Heading(h, {
          title: "Governance",
          subtitle: `Signed in as ${props.access.actor.name} · ${props.access.actor.role} in ${props.session.env}`,
        }),
        h.div.class("stack governance").children(
          AsyncResult.isFailure(state) &&
            ResourceState(h, { error: failureMessage(state.cause), retry: GovernanceMessage.ClickedRetry() }),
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
                .on("click", GovernanceMessage.ClickedTab({ name }))
                .key(name)
                .children(Icon(h), name),
            ),
          ),

          tab === "Reviews"
            ? Queue(h, {
                props,
                onEmit: {
                  Published: ({ snapshot }) => GovernanceMessage.PublishedQueueRelease({ snapshot }),
                },
              })
            : tab === "Team & access"
              ? Team(h, {
                  props: { session: props.session, access: props.access },
                  onEmit: { ChangedAccess: ({ access }) => GovernanceMessage.ChangedTeamAccess({ access }) },
                })
              : AuditLog(h, { props: { session: props.session } }),
        ),
      )
    },
  })
  .pipe(Component.provide([GetAccess.layer]))
