import { group, type DomEvent, handle } from "./view"
import { Effect } from "effect"
import { copyText, screen } from "./screen"
import { Check, Link2, RotateCcw, Shield, Trash2 } from "./icons"
import { Alert, Modal, ResourceState } from "./ui"
import { post, type Board, type StudioProps } from "./studio-ui"
import { definition } from "./dashboard-editor"

type DialogProps = StudioProps & { board: Board; close: () => void }
const url = (env: string, hash: string, external = false) => {
  const link = new URL(external ? "/shared" : location.pathname, location.origin)
  link.searchParams.set("env", env)
  link.hash = hash
  return link.href
}

const CopyField = screen(
  "CopyField",
  (_: { label: string; value: string }) => ({ copied: "" }),
  (ui, { label, value }) => {
    const [copied, copy] = ui.bind("copied")
    const { run, error } = ui.action("copy")
    return (h) => {
      return group(
        h.div.class("inline bottom").children(
          h.label.class("grow").children(
            label,
            h.input
              .attr("readonly", "")
              .prop("onfocus", (e: DomEvent<HTMLInputElement, globalThis.FocusEvent>) => e.target.select())
              .value(value),
          ),
          h.button
            .attr("type", "button")
            .on(
              "click",
              handle(() =>
                run(
                  copyText(value, "Select the field and copy its contents.").pipe(
                    Effect.map(() => copy(value)),
                  ),
                ),
              ),
            )
            .children(copied === value ? [Check(h), "Copied"] : [Link2(h), "Copy"]),
        ),
        error && h.small(error),
      )
    }
  },
)

export const ShareDialog = screen(
  "ShareDialog",
  ({ board }: DialogProps) => {
    const password = ""
    const expiry = ""
    const token = ""
    const shared = board.shared
    const viewers = board.viewers ?? []
    const editors = board.editors ?? []
    const access = board.access ?? "team"
    return { password, expiry, token, shared, viewers, editors, access }
  },
  (ui, { session, catalog, board, reload, close }) => {
    const { name, version: expected } = board
    const { busy, error, run } = ui.action()
    const [password, protect] = ui.bind("password")
    const [expiry, expire] = ui.bind("expiry")
    const [token, setToken] = ui.bind("token")
    const [shared, mark] = ui.bind("shared")
    const [viewers, setViewers] = ui.bind("viewers")
    const [editors, setEditors] = ui.bind("editors")
    const [access, setAccess] = ui.bind("access")
    const external = url(session.env, "share/" + token, true)
    const restricted = board.tiles.some((item) => item.environment)
    return (h) => {
      return Modal(h, {
        title: "Share dashboard",
        label: board.title,
        close: () => !busy && close(),
        children: h.div.class("modal-body stack").children(
          CopyField(h, { label: "Team link", value: url(session.env, "studio/" + name) }),
          catalog.admin && !restricted
            ? group(
                h.details(
                  h.summary(Shield(h), "Manage team access"),
                  h.form
                    .class("stack dashboard-access")
                    .prop("onsubmit", (e: DomEvent<HTMLFormElement, globalThis.SubmitEvent>) => {
                      e.preventDefault()
                      run(
                        Effect.gen(function* () {
                          yield* post(session, {
                            op: "dashboard",
                            dashboard: { ...definition(board), access, viewers, editors },
                            expected,
                          })
                          reload()
                          close()
                        }),
                      )
                    })
                    .children(
                      h.label(
                        "General access",
                        h.select
                          .value(access)
                          .on(
                            "change",
                            handle((e) => setAccess(e.value as typeof access)),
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
                            .on(
                              "change",
                              handle((e) => {
                                setEditors([
                                  ...editors.filter((member) => member !== id),
                                  ...(e.value === "edit" ? [id] : []),
                                ])
                                setViewers([
                                  ...viewers.filter((member) => member !== id),
                                  ...(e.value === "view" ? [id] : []),
                                ])
                              }),
                            )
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
                    token
                      ? group(
                          CopyField(h, { label: "External link", value: external }),
                          CopyField(h, {
                            label: "Embed code",
                            value:
                              '<iframe src="' +
                              external +
                              '" title="Waystone dashboard" width="100%" height="740" loading="lazy"></iframe>',
                          }),
                          h.small("Copy these before closing. The link is only shown once."),
                        )
                      : h.small("An external link is active."),
                    h.button
                      .class("danger start")
                      .disabled(busy)
                      .on(
                        "click",
                        handle(() =>
                          run(
                            Effect.gen(function* () {
                              yield* post(session, { op: "dashboardUnshare", name, expected })
                              setToken("")
                              mark(false)
                              reload()
                            }),
                          ),
                        ),
                      )
                      .children("Revoke external link"),
                  ),
                !token &&
                  h.form
                    .class("stack")
                    .prop("onsubmit", (e: DomEvent<HTMLFormElement, globalThis.SubmitEvent>) => {
                      e.preventDefault()
                      run(
                        Effect.gen(function* () {
                          const { token } = yield* post<{ token: string }>(session, {
                            op: "dashboardShare",
                            name,
                            expected,
                            password: password || undefined,
                            expiresAt: expiry ? new Date(expiry).getTime() : undefined,
                          })
                          setToken(token)
                          mark(true)
                          protect("")
                          reload()
                        }),
                      )
                    })
                    .children(
                      h.label(
                        "Password (optional)",
                        h.input
                          .attr("type", "password")
                          .attr("autocomplete", "new-password")
                          .attr("minlength", "8")
                          .attr("placeholder", "At least 8 characters")
                          .value(password)
                          .on(
                            "input",
                            handle((e) => protect(e.value)),
                          ),
                      ),
                      h.label(
                        "Expires at (optional, local time)",
                        h.input
                          .attr("type", "datetime-local")
                          .value(expiry)
                          .on(
                            "input",
                            handle((e) => expire(e.value)),
                          ),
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
    }
  },
)

type Revision = Board & { author?: string }
export const HistoryDialog = screen(
  "HistoryDialog",
  (_: DialogProps) => ({ versions: undefined as Revision[] | undefined, failure: "", attempt: 0 }),
  (ui, { session, board, reload, close }) => {
    const [versions, setVersions] = ui.bind("versions")
    const [failure, report] = ui.bind("failure")
    const [attempt, retry] = ui.bind("attempt")
    const { name, version: expected } = board
    const { busy, error, run } = ui.action()
    ui.effect(
      "dashboard-history",
      Effect.gen(function* () {
        report("")
        yield* post<{ versions: Revision[] }>(session, { op: "dashboardHistory", name }).pipe(
          Effect.match({
            onSuccess: (data) => setVersions(data.versions),
            onFailure: (error) => report(error.message),
          }),
        )
      }),
      [name, session, attempt],
    )
    return (h) => {
      return Modal(h, {
        title: "Version history",
        label: board.title,
        close: () => !busy && close(),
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
                              .on(
                                "click",
                                handle(() =>
                                  run(
                                    Effect.gen(function* () {
                                      yield* post(session, {
                                        op: "dashboardRestore",
                                        name,
                                        version: version.version,
                                        expected,
                                      })
                                      reload()
                                      close()
                                    }),
                                  ),
                                ),
                              )
                              .children(RotateCcw(h), "Restore v", String(version.version)),
                    ),
                )
              : ResourceState(h, { error: failure, retry: () => retry((v) => v + 1) }),
            error && Alert(h, { children: error }),
          ),
          !board.archived &&
            h.footer(
              h.button
                .class("danger")
                .disabled(busy)
                .on(
                  "click",
                  handle(() => {
                    if (
                      confirm(
                        "Move this dashboard to the archive and revoke its external link? You can restore it from history.",
                      )
                    )
                      run(
                        Effect.gen(function* () {
                          yield* post(session, { op: "dashboardDelete", name, expected })
                          reload()
                          close()
                        }),
                      )
                  }),
                )
                .children(Trash2(h), "Archive dashboard"),
            ),
        ),
      })
    }
  },
)

export const ArchiveDialog = screen(
  "ArchiveDialog",
  (_: Pick<DialogProps, "session" | "reload" | "close"> & { boards: Board[] }) => ({
    selected: new Set<string>(),
  }),
  (ui, { session, boards, reload, close }) => {
    const [selected, choose] = ui.bind("selected")
    const { busy, error, run } = ui.action()
    const limit = 100
    return (h) => {
      return Modal(h, {
        title: "Archive dashboards",
        close: () => !busy && close(),
        children: group(
          h.div.class("stack modal-body").children(
            h.p(
              "Archived dashboards leave the team list and their external links expire. You can recover each one from its revision history.",
            ),
            h.label.class("dashboard-check").children(
              h.input
                .attr("type", "checkbox")
                .checked(selected.size === Math.min(boards.length, limit))
                .on(
                  "input",
                  handle((e) => choose(new Set(e.checked ? boards.slice(0, limit).map((b) => b.name) : []))),
                ),
              boards.length > limit ? "Select first " + limit : "Select all matching dashboards",
            ),
            boards.map((b) =>
              h.label
                .class("dashboard-check")
                .key(b.name)
                .children(
                  h.input
                    .attr("type", "checkbox")
                    .checked(selected.has(b.name))
                    .disabled(selected.size >= limit && !selected.has(b.name))
                    .on(
                      "input",
                      handle((e) => {
                        const next = new Set(selected)
                        if (e.checked) next.add(b.name)
                        else next.delete(b.name)
                        choose(next)
                      }),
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
              .disabled(busy || !selected.size)
              .on(
                "click",
                handle(() => {
                  if (!confirm("Archive " + selected.size + " dashboards and revoke their external links?"))
                    return
                  run(
                    Effect.gen(function* () {
                      yield* post(session, {
                        op: "dashboardArchive",
                        boards: boards
                          .filter((b) => selected.has(b.name))
                          .map((b) => ({ name: b.name, expected: b.version })),
                      })
                      reload()
                      close()
                    }),
                  )
                }),
              )
              .children("Archive selected (", String(selected.size), ")"),
            h.button.attr("type", "button").disabled(busy).on("click", handle(close)).children("Cancel"),
          ),
        ),
      })
    }
  },
)
