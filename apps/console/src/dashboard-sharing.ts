import { Command, Component, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Redacted, Schema } from "effect"
import { group } from "./view"
import { copyText, failureMessage, SelectText } from "./effects"
import { Check, Link2, RotateCcw, Shield, Trash2 } from "./icons"
import { Alert, Modal, ResourceState } from "./ui"
import { Session, ConsoleApi, RequestError } from "./api"
import { BoardSchema, StudioProps } from "./studio-ui"
import { DashboardSchema } from "./studio-schema"
import { definition } from "./dashboard-editor"

const Credential = Schema.Redacted(Schema.String, { disallowJsonEncode: true })
const DialogEvents = UiSchema.TaggedEnum({ RequestedClose: {}, RequestedReload: {} })
const Pending = { busy: Schema.Boolean, error: Schema.String }
const idle = { busy: false, error: "" }
const address = typeof location === "undefined" ? "https://localhost/" : location.origin + location.pathname
const url = (env: string, hash: string, external = false) => {
  const link = new URL(external ? "/shared" : address, address)
  link.searchParams.set("env", env)
  link.hash = hash
  return Redacted.make(link.href)
}

const CopyFieldMessage = UiSchema.TaggedEnum({
  ClickedCopy: {},
  SucceededCopyValue: {},
  FailedCopyValue: { reason: Schema.String },
})
const CopyValue = Command.make("CopyValue", { args: { value: Credential } }, ({ value }) =>
  copyText(Redacted.value(value), "Select the field and copy its contents.").pipe(
    Effect.matchCause({
      onSuccess: () => CopyFieldMessage.SucceededCopyValue(),
      onFailure: (cause) => CopyFieldMessage.FailedCopyValue({ reason: failureMessage(cause) }),
    }),
  ),
)
const CopyField = Html.component({
  name: "CopyField",
  props: Schema.Struct({ label: Schema.String, value: Credential }),
  model: Schema.Struct({ copied: Schema.Boolean, error: Schema.String }),
  message: CopyFieldMessage,
  restore: false,
}).make({
  init: () => ({ copied: false, error: "" }),
  update: {
    ClickedCopy: ($) => $.run(CopyValue.make({ value: $.props.value })),
    SucceededCopyValue: ($) => $.evolve({ copied: true, error: "" }),
    FailedCopyValue: ($, { reason }) => $.evolve({ copied: false, error: reason }),
  },
  view: (h, { copied, error }) =>
    h.div.class("stack").children(
      h.div.class("inline bottom").children(
        h.label
          .class("grow")
          .children(
            h.props.label,
            h.input.attr("readonly", "").onMount(SelectText()).value(Redacted.value(h.props.value)),
          ),
        h.button
          .attr("type", "button")
          .on("click", CopyFieldMessage.ClickedCopy())
          .children(copied ? [Check(h), "Copied"] : [Link2(h), "Copy"]),
      ),
      error && h.small(error),
    ),
})

const SharedToken = Schema.Struct({ token: Schema.String })
const Access = Schema.Literals(["team", "private"])
const TeamAccess = {
  access: Access,
  viewers: Schema.Array(Schema.String),
  editors: Schema.Array(Schema.String),
}
const SharingAction = UiSchema.TaggedEnum({
  GrantAccess: TeamAccess,
  CreateLink: { password: Credential, expiry: Schema.String },
  RevokeLink: {},
})
const ShareDialogMessage = UiSchema.TaggedEnum({
  ClickedClose: {},
  SelectedAccess: { access: TeamAccess.access },
  SelectedMemberRole: { id: Schema.String, role: Schema.String },
  SubmittedAccess: {},
  SubmittedLink: {},
  ClickedRevoke: {},
  UpdatedPassword: { password: Credential },
  UpdatedExpiry: { expiry: Schema.String },
  SucceededGrantAccess: {},
  SucceededCreateLink: { token: Credential },
  SucceededRevokeLink: {},
  FailedChangeSharing: { error: Schema.String },
})

class ChangeSharing extends Command.Service<ChangeSharing>()("dashboards/ChangeSharing", {
  args: { session: Session, board: BoardSchema, action: SharingAction },
  success: ShareDialogMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { post, run } = yield* ConsoleApi
      return ({ session, board, action }) =>
        Effect.gen(function* () {
          const { name, version: expected } = board
          switch (action._tag) {
            case "GrantAccess":
              yield* post(session, {
                op: "dashboard",
                dashboard: {
                  ...definition(board),
                  access: action.access,
                  viewers: [...action.viewers],
                  editors: [...action.editors],
                },
                expected,
              })
              return ShareDialogMessage.SucceededGrantAccess()
            case "RevokeLink":
              yield* post(session, { op: "dashboardUnshare", name, expected })
              return ShareDialogMessage.SucceededRevokeLink()
            case "CreateLink": {
              const password = Redacted.value(action.password)
              const { token } = yield* run(SharedToken)(session, {
                op: "dashboardShare",
                name,
                expected,
                ...(password ? { password } : {}),
                ...(action.expiry ? { expiresAt: Date.parse(action.expiry) } : {}),
              })
              return ShareDialogMessage.SucceededCreateLink({ token: Redacted.make(token) })
            }
          }
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.succeed(ShareDialogMessage.FailedChangeSharing({ error: failureMessage(cause) })),
          ),
        )
    }),
  )
}

export const ShareDialog = Html.component({
  name: "ShareDialog",
  props: Schema.Struct({ ...StudioProps, board: BoardSchema }),
  model: Schema.Struct({
    ...Pending,
    ...TeamAccess,
    password: Credential,
    expiry: Schema.String,
    token: Schema.NullOr(Credential),
    shared: Schema.Boolean,
  }),
  message: ShareDialogMessage,
  events: DialogEvents,
  restore: false,
})
  .make({
    init: ({ props: { board } }) => ({
      ...idle,
      password: Redacted.make(""),
      expiry: "",
      token: null,
      shared: !!board.shared,
      viewers: board.viewers ?? [],
      editors: board.editors ?? [],
      access: board.access ?? "team",
    }),
    update: ($, message) => {
      const { board, session } = $.props
      const { access, viewers, editors, password, expiry, busy } = $.model
      const change = (action: typeof SharingAction.Type) =>
        busy
          ? $.model
          : $.evolve({ busy: true, error: "" }).run(ChangeSharing.make({ session, board, action }))
      return ShareDialogMessage.match(message, {
        ClickedClose: () => (busy ? $.model : $.emit(DialogEvents.RequestedClose())),
        SelectedAccess: ({ access }) => $.evolve({ access }),
        SelectedMemberRole: ({ id, role }) =>
          $.evolve({
            editors: [...editors.filter((x) => x !== id), ...(role === "edit" ? [id] : [])],
            viewers: [...viewers.filter((x) => x !== id), ...(role === "view" ? [id] : [])],
          }),
        UpdatedPassword: ({ password }) => $.evolve({ password }),
        UpdatedExpiry: ({ expiry }) => $.evolve({ expiry }),
        SubmittedAccess: () => change(SharingAction.GrantAccess({ access, viewers, editors })),
        SubmittedLink: () => change(SharingAction.CreateLink({ password, expiry })),
        ClickedRevoke: () => change(SharingAction.RevokeLink()),
        SucceededGrantAccess: () =>
          $.evolve(idle).emit(DialogEvents.RequestedReload()).emit(DialogEvents.RequestedClose()),
        SucceededCreateLink: ({ token }) =>
          $.evolve({ ...idle, shared: true, token, password: Redacted.make("") }).emit(
            DialogEvents.RequestedReload(),
          ),
        SucceededRevokeLink: () =>
          $.evolve({ ...idle, shared: false, token: null }).emit(DialogEvents.RequestedReload()),
        FailedChangeSharing: ({ error }) => $.evolve({ busy: false, error }),
      })
    },
    view: (h, { busy, error, access, editors, viewers, expiry, password, token, shared }) => {
      const { board, session, catalog } = h.props
      const { name } = board
      const external = token ? url(session.env, "share/" + Redacted.value(token), true) : null
      const restricted = board.tiles.some((item) => item.environment)
      return Modal(h, {
        title: "Share dashboard",
        label: board.title,
        close: ShareDialogMessage.ClickedClose(),
        children: h.div.class("modal-body stack").children(
          CopyField(h, {
            key: "team",
            props: { label: "Team link", value: url(session.env, "studio/" + name) },
          }),
          catalog.admin && !restricted
            ? group(
                h.details(
                  h.summary(Shield(h), "Manage team access"),
                  h.form
                    .class("stack dashboard-access")
                    .on("submit", ShareDialogMessage.SubmittedAccess())
                    .children(
                      h.label(
                        "General access",
                        h.select
                          .value(access)
                          .on("change", (e) =>
                            Schema.is(Access)(e.value)
                              ? ShareDialogMessage.SelectedAccess({ access: e.value })
                              : undefined,
                          )
                          .children(
                            h.option.attr("value", "team").children("Anyone on the team"),
                            h.option.attr("value", "private").children("Admins and invited members"),
                          ),
                      ),
                      catalog.members?.map(({ name, id }) =>
                        h.label.key(id).children(
                          name,
                          h.select
                            .value(editors.includes(id) ? "edit" : viewers.includes(id) ? "view" : "")
                            .on("change", (e) => ShareDialogMessage.SelectedMemberRole({ id, role: e.value }))
                            .children(
                              h.option
                                .attr("value", "")
                                .children(access === "team" ? "View via team" : "No invite"),
                              h.option.attr("value", "view").children("Can view"),
                              h.option.attr("value", "edit").children("Can edit layout and notes"),
                            ),
                        ),
                      ),
                      shared && Alert(h, { children: "Saving access revokes the current external link." }),
                      h.button.class("start").disabled(busy).children("Save access"),
                    ),
                ),
                h.h3("External link and embed"),
                h.p(
                  "Recipients can see the saved results without a team account. Editing this dashboard or creating a new link revokes the previous link.",
                ),
                shared &&
                  h.div.class("stack").children(
                    external
                      ? group(
                          CopyField(h, {
                            key: "external",
                            props: { label: "External link", value: external },
                          }),
                          CopyField(h, {
                            key: "embed",
                            props: {
                              label: "Embed code",
                              value: Redacted.make(
                                '<iframe src="' +
                                  Redacted.value(external) +
                                  '" title="Waystone dashboard" width="100%" height="740" loading="lazy"></iframe>',
                              ),
                            },
                          }),
                          h.small("Copy these before closing. The link is only shown once."),
                        )
                      : h.small("An external link is active."),
                    h.button
                      .class("danger start")
                      .disabled(busy)
                      .on("click", ShareDialogMessage.ClickedRevoke())
                      .children("Revoke external link"),
                  ),
                !token &&
                  h.form
                    .class("stack")
                    .on("submit", ShareDialogMessage.SubmittedLink())
                    .children(
                      h.label(
                        "Password (optional)",
                        h.input
                          .attr("type", "password")
                          .attr("autocomplete", "new-password")
                          .attr("minlength", "8")
                          .attr("placeholder", "At least 8 characters")
                          .value(Redacted.value(password))
                          .on("input", (e) =>
                            ShareDialogMessage.UpdatedPassword({ password: Redacted.make(e.value) }),
                          ),
                      ),
                      h.label(
                        "Expires at (optional, local time)",
                        h.input
                          .attr("type", "datetime-local")
                          .value(expiry)
                          .on("input", (e) => ShareDialogMessage.UpdatedExpiry({ expiry: e.value })),
                      ),
                      h.button
                        .class("primary start")
                        .disabled(busy)
                        .children(shared ? "Replace external link" : "Create external link"),
                    ),
              )
            : h.small(
                restricted
                  ? "Only owners can open this cross-environment dashboard."
                  : "Only signed-in members with access can open this link.",
              ),
          error && Alert(h, { children: error }),
        ),
      })
    },
  })
  .pipe(Component.provide(ChangeSharing.layer))

const Revision = Schema.Struct({
  ...DashboardSchema.fields,
  createdAt: Schema.Number,
  version: Schema.Number,
  author: Schema.optionalKey(Schema.String),
})
const History = Schema.Struct({ versions: Schema.Array(Revision) })
class DashboardHistory extends Query.Service<DashboardHistory>()("dashboards/DashboardHistory", {
  args: { session: Session, name: Schema.String, version: Schema.Number, attempt: Schema.Number },
  success: Schema.Array(Revision),
  error: RequestError,
  staleTime: 0,
  idleTimeToLive: 0,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { run } = yield* ConsoleApi
      return ({ session, name }) =>
        run(History)(session, { op: "dashboardHistory", name }).pipe(Effect.map(({ versions }) => versions))
    }),
  )
}
const HistoryDialogMessage = UiSchema.TaggedEnum({
  ClickedClose: {},
  ClickedRetry: {},
  ClickedRestore: { version: Schema.Number },
  ClickedArchive: {},
  SucceededChangeRevision: {},
  CancelledArchive: {},
  FailedChangeRevision: { error: Schema.String },
})
class ChangeRevision extends Command.Service<ChangeRevision>()("dashboards/ChangeRevision", {
  args: {
    session: Session,
    name: Schema.String,
    expected: Schema.Number,
    version: Schema.NullOr(Schema.Number),
  },
  success: HistoryDialogMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { post } = yield* ConsoleApi
      return ({ session, name, expected, version }) =>
        Effect.gen(function* () {
          if (
            version === null &&
            !confirm(
              "Move this dashboard to the archive and revoke its external link? You can restore it from history.",
            )
          )
            return HistoryDialogMessage.CancelledArchive()
          yield* post(
            session,
            version === null
              ? { op: "dashboardDelete", name, expected }
              : { op: "dashboardRestore", name, expected, version },
          )
          return HistoryDialogMessage.SucceededChangeRevision()
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.succeed(HistoryDialogMessage.FailedChangeRevision({ error: failureMessage(cause) })),
          ),
        )
    }),
  )
}
export const HistoryDialog = Html.component({
  name: "HistoryDialog",
  props: Schema.Struct({ session: Session, board: BoardSchema }),
  model: Schema.Struct({ ...Pending, attempt: Schema.Number }),
  message: HistoryDialogMessage,
  events: DialogEvents,
  queries: {
    history: {
      query: DashboardHistory,
      args: ({ props: { session, board }, model }) => ({
        session,
        name: board.name,
        version: board.version,
        attempt: model.attempt,
      }),
      dropPrevious: true,
    },
  },
})
  .make({
    init: () => ({ ...idle, attempt: 0 }),
    update: ($, message) => {
      const { session, board } = $.props
      const change = (version: number | null) =>
        $.model.busy
          ? $.model
          : $.evolve({ busy: true, error: "" }).run(
              ChangeRevision.make({ session, name: board.name, expected: board.version, version }),
            )
      return HistoryDialogMessage.match(message, {
        ClickedClose: () => ($.model.busy ? $.model : $.emit(DialogEvents.RequestedClose())),
        ClickedRetry: () => $.evolve({ attempt: (n) => n + 1 }),
        ClickedRestore: ({ version }) => change(version),
        ClickedArchive: () => change(null),
        CancelledArchive: () => $.evolve(idle),
        SucceededChangeRevision: () =>
          $.evolve(idle).emit(DialogEvents.RequestedReload()).emit(DialogEvents.RequestedClose()),
        FailedChangeRevision: ({ error }) => $.evolve({ busy: false, error }),
      })
    },
    view: (h, { busy, error }) => {
      const { board } = h.props
      const { history } = h.queries
      const versions = history._tag === "Success" ? history.value : undefined
      const failure = history._tag === "Failure" ? failureMessage(history.cause) : undefined
      return Modal(h, {
        title: "Version history",
        label: board.title,
        close: HistoryDialogMessage.ClickedClose(),
        children: group(
          h.div.class("modal-body stack").children(
            h.p(
              "Restore an earlier revision as a new version. This keeps current team permissions and revokes the active external link.",
            ),
            versions
              ? versions.map((version) =>
                  h.div
                    .class("between studio-wrap")
                    .key(String(version.version))
                    .children(
                      h.div
                        .class("dashboard-description stack")
                        .children(
                          h.strong(
                            "v",
                            String(version.version),
                            " · ",
                            version.title,
                            version.archived && " · Archived",
                          ),
                          h.small(
                            new Date(version.createdAt).toLocaleString(),
                            " · ",
                            String(version.tiles.length),
                            " tiles",
                            version.author && " · " + version.author,
                          ),
                        ),
                      version.version === board.version
                        ? h.span.class("badge").children("Current")
                        : !version.archived &&
                            h.button
                              .disabled(busy)
                              .on("click", HistoryDialogMessage.ClickedRestore({ version: version.version }))
                              .children(RotateCcw(h), "Restore v", String(version.version)),
                    ),
                )
              : ResourceState(h, { error: failure, retry: HistoryDialogMessage.ClickedRetry() }),
            error && Alert(h, { children: error }),
          ),
          !board.archived &&
            h.footer(
              h.button
                .class("danger")
                .disabled(busy)
                .on("click", HistoryDialogMessage.ClickedArchive())
                .children(Trash2(h), "Archive dashboard"),
            ),
        ),
      })
    },
  })
  .pipe(Component.provide([DashboardHistory.layer, ChangeRevision.layer]))

const limit = 100
const ArchiveDialogMessage = UiSchema.TaggedEnum({
  ClickedClose: {},
  ToggledAll: { checked: Schema.Boolean },
  ToggledBoard: { name: Schema.String, checked: Schema.Boolean },
  ClickedArchive: {},
  CancelledArchive: {},
  SucceededArchiveBoards: {},
  FailedArchiveBoards: { error: Schema.String },
})
class ArchiveBoards extends Command.Service<ArchiveBoards>()("dashboards/ArchiveBoards", {
  args: {
    session: Session,
    boards: Schema.Array(Schema.Struct({ name: Schema.String, expected: Schema.Number })),
  },
  success: ArchiveDialogMessage,
  mode: "queue",
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const { post } = yield* ConsoleApi
      return ({ session, boards }) =>
        Effect.gen(function* () {
          if (!confirm("Archive " + boards.length + " dashboards and revoke their external links?"))
            return ArchiveDialogMessage.CancelledArchive()
          yield* post(session, { op: "dashboardArchive", boards: [...boards] })
          return ArchiveDialogMessage.SucceededArchiveBoards()
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.succeed(ArchiveDialogMessage.FailedArchiveBoards({ error: failureMessage(cause) })),
          ),
        )
    }),
  )
}
export const ArchiveDialog = Html.component({
  name: "ArchiveDialog",
  props: Schema.Struct({ session: Session, boards: Schema.Array(BoardSchema) }),
  model: Schema.Struct({ ...Pending, selected: Schema.Array(Schema.String) }),
  message: ArchiveDialogMessage,
  events: DialogEvents,
})
  .make({
    init: () => ({ ...idle, selected: [] }),
    update: {
      ClickedClose: ($) => ($.model.busy ? $.model : $.emit(DialogEvents.RequestedClose())),
      ToggledAll: ($, { checked }) =>
        $.evolve({ selected: checked ? $.props.boards.slice(0, limit).map((b) => b.name) : [] }),
      ToggledBoard: ($, { name, checked }) =>
        $.evolve({
          selected: (selection) => (checked ? [...selection, name] : selection.filter((b) => b !== name)),
        }),
      ClickedArchive: ($) => {
        const boards = $.props.boards
          .filter((b) => $.model.selected.includes(b.name))
          .map((b) => ({ name: b.name, expected: b.version }))
        return $.model.busy || !boards.length
          ? $.model
          : $.evolve({ busy: true, error: "" }).run(ArchiveBoards.make({ session: $.props.session, boards }))
      },
      CancelledArchive: ($) => $.evolve(idle),
      SucceededArchiveBoards: ($) =>
        $.evolve(idle).emit(DialogEvents.RequestedReload()).emit(DialogEvents.RequestedClose()),
      FailedArchiveBoards: ($, { error }) => $.evolve({ busy: false, error }),
    },
    view: (h, { busy, error, selected }) => {
      const { boards } = h.props
      return Modal(h, {
        title: "Archive dashboards",
        close: ArchiveDialogMessage.ClickedClose(),
        children: group(
          h.div.class("stack modal-body").children(
            h.p(
              "Archived dashboards leave the team list and their external links expire. You can recover each one from its revision history.",
            ),
            h.label.class("dashboard-check").children(
              h.input
                .attr("type", "checkbox")
                .checked(selected.length === Math.min(boards.length, limit))
                .on("input", (e) => ArchiveDialogMessage.ToggledAll({ checked: e.checked })),
              boards.length > limit ? "Select first " + limit : "Select all matching dashboards",
            ),
            boards.map((b) =>
              h.label
                .class("dashboard-check")
                .key(b.name)
                .children(
                  h.input
                    .attr("type", "checkbox")
                    .checked(selected.includes(b.name))
                    .disabled(selected.length >= limit && !selected.includes(b.name))
                    .on("input", (e) =>
                      ArchiveDialogMessage.ToggledBoard({ checked: e.checked, name: b.name }),
                    ),
                  b.title,
                  " · v",
                  String(b.version),
                ),
            ),
          ),
          h.footer(
            error && Alert(h, { children: error }),
            h.button
              .attr("type", "button")
              .class("danger")
              .disabled(busy || !selected.length)
              .on("click", ArchiveDialogMessage.ClickedArchive())
              .children("Archive selected (", String(selected.length), ")"),
            h.button
              .attr("type", "button")
              .disabled(busy)
              .on("click", ArchiveDialogMessage.ClickedClose())
              .children("Cancel"),
          ),
        ),
      })
    },
  })
  .pipe(Component.provide(ArchiveBoards.layer))
