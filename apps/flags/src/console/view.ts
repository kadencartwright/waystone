import { Component, Mount, type View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import type { Message } from "./screen"

export type UI = Html.H<Message>
export type Markup = (h: UI) => View.Content<Message> | View.Children<Message, never> | null
export const group = (...items: Content[]): View.Children<Message, never> => items.flat()
const isGroup = (value: Content): value is View.Children<Message, never> => Array.isArray(value)
export function render(h: UI, view: Markup | null): View.Content<Message> {
  const result = view?.(h)
  if (!result) return h.text("")
  return isGroup(result) ? h.div.class("view-fragment").children(result) : result
}
export type Content = View.Input<Message>
export type Child = View.Children<Message, never>[number]
export type DomEvent<T, E extends Event = Event> = E & { target: T; currentTarget: T }
export type FormEvent<T> = DomEvent<T, SubmitEvent>
export type PointerEvent<T> = DomEvent<T, globalThis.PointerEvent>
export const attribute = (value: string | number | boolean | null | undefined) =>
  value == null ? undefined : String(value)

// Field setters deliver to the owning component via its subscription. A
// handler that has already sent its message returns no second message.
export const handle =
  <A>(f: (payload: A) => void) =>
  (payload: A) => {
    f(payload)
    return undefined
  }

type Ref = { current: Element | null } | ((node: Element | null) => void)
const attach = (ref: Ref, el: Element | null) => {
  if (typeof ref === "function") ref(el)
  else ref.current = el
}
export const BindElement = Mount.make(
  "BindElement",
  {
    args: {
      ref: Schema.declare<Ref>((v): v is Ref => typeof v === "function" || (!!v && typeof v === "object")),
    },
  },
  (el: unknown, { ref }) =>
    Effect.sync(() => attach(ref, el as Element)).pipe(
      Effect.andThen(Effect.never),
      Effect.ensuring(Effect.sync(() => attach(ref, null))),
      Effect.as(Component.noop),
    ),
)
export const SelectDefault = Mount.make(
  "SelectDefault",
  { args: { value: Schema.String } },
  (el: unknown, { value }) =>
    Effect.sync(() => {
      ;(el as HTMLSelectElement).value = value
      return Component.noop
    }),
)

// The console's CSP rejects style attributes. Dynamic geometry is assigned
// through the DOM style property so charts work with the same policy as forms.
export const css = (style: Html.Style) =>
  Object.entries(style)
    .filter(([, value]) => !!value)
    .map(([name, value]) => name.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()) + ":" + value)
    .join(";")
