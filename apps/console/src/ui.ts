import { type UI } from "./view"
import type { Content } from "./view"
import { AlertCircle, Check, X } from "./icons"

export const pretty = (value: unknown) => JSON.stringify(value, null, 2)
export const percent = (rate: number) =>
  rate.toLocaleString(undefined, { style: "percent", maximumFractionDigits: 2 })
export const count = (n: number) => n.toLocaleString()
export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err))

export function Brand<M>(h: UI<M>) {
  return h.div
    .class("brand")
    .children(h.span.class("stones").attr("aria-hidden", "true").children(h.i, h.i, h.i), "Waystone")
}

export function Modal<M>(
  h: UI<M>,
  {
    title,
    label,
    children,
    close,
    wide,
  }: {
    title: string
    label?: string | undefined
    children: Content<M>
    close: M | undefined
    wide?: boolean
  },
) {
  return h.dialog
    .attr("aria-label", title)
    .class(wide ? "wide" : "")
    .modal(true)
    .on("cancel", () => close, { preventDefault: true })
    .children(
      h.div.class("modal-head").children(
        h.div(label && h.div.class("eyebrow").children(label), h.h2(title)),
        h.button
          .attr("type", "button")
          .class("icon ghost")
          .attr("aria-label", "Close")
          .on("click", () => close)
          .children(X(h)),
      ),
      children,
    )
}

export function Alert<M>(h: UI<M>, { children, success }: { children: Content<M>; success?: boolean }) {
  return h.div
    .attr("role", success ? "status" : "alert")
    .class(`alert ${success ? "success" : ""}`)
    .children(success ? Check(h) : AlertCircle(h), h.div(children))
}

export function Toggle<M>(h: UI<M>, { on, label, change }: { on: boolean; label: string; change: M }) {
  return h.button
    .attr("type", "button")
    .attr("role", "switch")
    .attr("aria-checked", on ? "true" : "false")
    .attr("aria-label", label)
    .class("toggle")
    .on("click", change)
    .children(h.span)
}

export function Heading<M>(
  h: UI<M>,
  {
    title,
    subtitle,
    children,
  }: {
    title: string
    subtitle: string
    children?: Content<M>
  },
) {
  return h.div.class("heading").children(h.div(h.h1(title), h.p(subtitle)), children)
}

export function ResourceState<M>(h: UI<M>, { error, retry }: { error?: string | undefined; retry: M }) {
  return error
    ? h.div
        .class("stack")
        .children(
          Alert(h, { children: error }),
          h.button.class("start").on("click", retry).children("Try again"),
        )
    : h.p.attr("role", "status").children("Loading…")
}
