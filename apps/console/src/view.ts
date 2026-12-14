import { Component, Mount, type View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Effect, Schema } from "effect"

export type UI<M> = Html.H<M>
export type Content<M> = View.Input<M>
export type Child<M> = View.Children<M, never>[number]
export const group = <M>(...items: View.Input<M>[]): View.Children<M, never> => items.flat()
export const attribute = (value: string | number | boolean | null | undefined) =>
  value == null ? undefined : String(value)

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
