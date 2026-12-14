import { group, handle } from "./view"
import { Effect } from "effect"
import { screen } from "./screen"
import { RefreshCw } from "./icons"
import { request, getResource, type Session } from "./api"
import { Heading, Alert } from "./ui"

type Delivery = { version: number; attempt: number; due: number | null; status: number | null }
type Hooks = { url: string; hosts: string[]; deliveries: Delivery[] }
const status = (d: Delivery) =>
  d.status === -1
    ? "Cancelled"
    : d.status === null
      ? "Queued"
      : d.status === 0
        ? "Connection failed"
        : "HTTP " + d.status
export const Integrations = screen(
  "Integrations",
  (_: { session: Session }) => {
    const resourceAttempt = 0
    const resourceResult: { data?: Hooks; error?: string } = {}
    const url = undefined as string | undefined
    const secret = ""
    return { resourceAttempt, resourceResult, url, secret }
  },
  (ui, { session }) => {
    const hooks = getResource<Hooks>(ui, session, "hooks")
    const [url, setUrl] = ui.bind("url")
    const [secret, setSecret] = ui.bind("secret")
    const { busy, error, run } = ui.action()
    const save = (next: string, version?: number) => {
      if (
        !version &&
        hooks.data?.url &&
        !confirm(
          "Changing the webhook cancels pending deliveries and invalidates the old signing secret. Continue?",
        )
      )
        return
      run(
        Effect.gen(function* () {
          const saved = yield* request<{ secret?: string }>(
            session,
            version ? "hooks/" + version : "hooks",
            version ? { retry: true } : { url: next },
          )
          if (!version) {
            setSecret(saved.secret ?? "")
            setUrl(undefined)
          }
          hooks.retry()
        }),
      )
    }
    const data = hooks.data
    return (h) => {
      return group(
        Heading(h, {
          title: "Integrations",
          subtitle: "Deliver signed release notifications to your backend.",
          children: h.button.on("click", handle(hooks.retry)).children(RefreshCw(h), "Refresh"),
        }),
        h.div.class("stack").children(
          (error || hooks.error) && Alert(h, { children: error || hooks.error }),
          secret &&
            h.div.class("card pad stack").children(
              h.h3("Save this signing secret now"),
              h.p("It will only be shown once. Store it on the receiving server."),
              h.pre(secret),
              h.button
                .class("start")
                .on(
                  "click",
                  handle(() => setSecret("")),
                )
                .children("Hide secret"),
            ),
          data &&
            group(
              h.section.class("card pad stack").children(
                h.div
                  .class("between")
                  .children(
                    h.h2("Release webhook"),
                    h.span.class("badge").children(data.url ? "Configured" : "Off"),
                  ),
                h.p(
                  "Send a signed POST after each publication. The message includes the environment, version and publication time. Rules, values and credentials stay private.",
                ),
                h.label(
                  "Endpoint URL",
                  h.input
                    .attr("type", "url")
                    .attr("placeholder", "https://hooks.example.com/releases")
                    .value(url ?? data.url)
                    .on(
                      "input",
                      handle((e) => setUrl(e.value)),
                    ),
                ),
                h.small(
                  data.hosts.length
                    ? "Allowed hosts include " + data.hosts.join(", ")
                    : "Set WEBHOOK_HOSTS to the allowed HTTPS hostnames in your Alchemy deployment to enable delivery.",
                ),
                h.div.class("inline").children(
                  h.button
                    .class("primary")
                    .disabled(busy || !data.hosts.length || !(url ?? data.url))
                    .on(
                      "click",
                      handle(() => save(url ?? data.url)),
                    )
                    .children(data.url ? "Save and rotate secret" : "Create webhook"),
                  data.url &&
                    h.button
                      .disabled(busy)
                      .on(
                        "click",
                        handle(() => save("")),
                      )
                      .children("Remove webhook"),
                ),
                h.details(
                  h.summary("Verify incoming requests"),
                  h.p(
                    "Compute HMAC-SHA256 over the Flagstone-Timestamp header, a dot and the exact request body with the signing secret. Compare the lowercase hex digest with Flagstone-Signature after removing its v1= prefix. Check timestamp freshness and deduplicate by Flagstone-Id.",
                  ),
                ),
              ),
              h.section.class("card pad stack").children(
                h.h2("Recent deliveries"),
                !data.deliveries.length
                  ? h.p(
                      "Publish after configuring the endpoint to see deliveries. The production Worker processes the queue every minute.",
                    )
                  : h.div.class("table-wrap").children(
                      h.table(
                        h.thead(
                          h.tr(h.th("Release"), h.th("Status"), h.th("Attempts"), h.th("Next attempt")),
                        ),
                        h.tbody(
                          data.deliveries.map((d) =>
                            h.tr.key(String(d.version)).children(
                              h.td("v", String(d.version)),
                              h.td(status(d)),
                              h.td(String(d.attempt)),
                              h.td(
                                d.due
                                  ? new Date(d.due * 1000).toLocaleString()
                                  : d.attempt >= 6 && d.status !== -1 && (!d.status || d.status >= 300)
                                    ? h.button
                                        .disabled(busy)
                                        .on(
                                          "click",
                                          handle(() => save("", d.version)),
                                        )
                                        .children("Retry")
                                    : "—",
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
              ),
            ),
          h.section.class("card pad stack").children(
            h.h2("Application SDKs"),
            h.p(
              "Use the server key for Effect, Node.js and .NET applications. Give browsers a scoped session issued by your server.",
            ),
            h.pre(`@waystone/server/effect
@waystone/server/openfeature
@waystone/browser
@waystone/browser/openfeature
Waystone.Server (.NET)`),
          ),
        ),
      )
    }
  },
)
