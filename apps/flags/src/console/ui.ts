import { type UI, type DomEvent, handle } from "./view"
import type { Content } from "./view"
import { AlertCircle, Check, X } from "./icons"

export const pretty = (value: unknown) => JSON.stringify(value, null, 2)
export const percent = (rate: number) =>
  rate.toLocaleString(undefined, { style: "percent", maximumFractionDigits: 2 })
export const count = (n: number) => n.toLocaleString()
export const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err))

export function Brand(h: UI) {
  return h.div
    .class("brand")
    .children(h.span.class("stones").attr("aria-hidden", "true").children(h.i, h.i, h.i), "Waystone")
}

export function Modal(
  h: UI,
  {
    title,
    label,
    children,
    close,
    wide,
  }: {
    title: string
    label?: string
    children: Content
    close: () => void
    wide?: boolean
  },
) {
  return h.dialog
    .attr("aria-label", title)
    .class(wide ? "wide" : "")
    .modal(true)
    .prop("oncancel", (event: DomEvent<HTMLDialogElement, globalThis.Event>) => {
      event.preventDefault()
      close()
    })
    .children(
      h.div
        .class("modal-head")
        .children(
          h.div(label && h.div.class("eyebrow").children(label), h.h2(title)),
          h.button
            .attr("type", "button")
            .class("icon ghost")
            .attr("aria-label", "Close")
            .on("click", handle(close))
            .children(X(h)),
        ),
      children,
    )
}

export function Alert(h: UI, { children, success }: { children: Content; success?: boolean }) {
  return h.div
    .attr("role", success ? "status" : "alert")
    .class(`alert ${success ? "success" : ""}`)
    .children(success ? Check(h) : AlertCircle(h), h.div(children))
}

export function Toggle(h: UI, { on, label, change }: { on: boolean; label: string; change: () => void }) {
  return h.button
    .attr("type", "button")
    .attr("role", "switch")
    .attr("aria-checked", on ? "true" : "false")
    .attr("aria-label", label)
    .class("toggle")
    .on("click", handle(change))
    .children(h.span)
}

export function Heading(
  h: UI,
  {
    title,
    subtitle,
    children,
  }: {
    title: string
    subtitle: string
    children?: Content
  },
) {
  return h.div.class("heading").children(h.div(h.h1(title), h.p(subtitle)), children)
}

export function ResourceState(h: UI, { error, retry }: { error?: string; retry: () => void }) {
  return error
    ? h.div
        .class("stack")
        .children(
          Alert(h, { children: error }),
          h.button.class("start").on("click", handle(retry)).children("Try again"),
        )
    : h.p.attr("role", "status").children("Loading…")
}
