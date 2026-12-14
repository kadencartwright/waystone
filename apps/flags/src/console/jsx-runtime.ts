import { Component, Mount, type View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import type { Message } from "./screen"

// JSX is just notation for Effect UI builders. Components, keyed children,
// diffing, form controls, mounting and server output all belong to Effect UI.
export type Markup = (h: Html.H<Message>, path: string) => View.Input<Message>
export type Content = Markup | string | number | boolean | null | undefined | readonly Content[]
export type DomEvent<T, E extends Event = Event> = E & { target: T; currentTarget: T }
export type FormEvent<T> = DomEvent<T, SubmitEvent>
export type PointerEvent<T> = DomEvent<T, globalThis.PointerEvent>

type Props<T> = {
  [attribute: string]: unknown
  children?: Content
  style?: Record<string, string | number | undefined>
  ref?: { current: T | null } | ((node: T | null) => void)
  onClick?: (e: DomEvent<T, MouseEvent>) => void
  onChange?: (e: DomEvent<T>) => void
  onSubmit?: (e: FormEvent<T>) => void
  onScroll?: (e: DomEvent<T>) => void
  onKeyDown?: (e: DomEvent<T, KeyboardEvent>) => void
  onFocus?: (e: DomEvent<T, FocusEvent>) => void
  onBlur?: (e: DomEvent<T, FocusEvent>) => void
  onCancel?: (e: DomEvent<T>) => void
  onPointerDown?: (e: PointerEvent<T>) => void
  onPointerMove?: (e: PointerEvent<T>) => void
  onPointerEnter?: (e: PointerEvent<T>) => void
  onPointerLeave?: (e: PointerEvent<T>) => void
  onDragStart?: (e: DomEvent<T, DragEvent> & { dataTransfer: DataTransfer }) => void
  onDragEnd?: (e: DomEvent<T, DragEvent>) => void
  onDragOver?: (e: DomEvent<T, DragEvent>) => void
  onDrop?: (e: DomEvent<T, DragEvent>) => void
}
type Tags = HTMLElementTagNameMap & Omit<SVGElementTagNameMap, keyof HTMLElementTagNameMap>
export namespace JSX {
  export type Element = Markup
  export type IntrinsicElements = { [K in keyof Tags]: Props<Tags[K]> }
  export interface IntrinsicAttributes {
    key?: string | number
  }
  export interface ElementChildrenAttribute {
    children: unknown
  }
}
type Ref = NonNullable<Props<Element>["ref"]>
const attach = (ref: Ref, el: Element | null) => {
  if (typeof ref === "function") ref(el)
  else ref.current = el
}
const BindElement = Mount.make(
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
const SelectDefault = Mount.make(
  "SelectDefault",
  { args: { value: Schema.String } },
  (el: unknown, { value }) =>
    Effect.sync(() => {
      ;(el as HTMLSelectElement).value = value
      return Component.noop
    }),
)
const svgAttribute =
  /^(stroke[A-Z]|fillRule|clipPath|fontSize|textAnchor|vectorEffect|stopColor|stopOpacity|dominantBaseline)/
const kebab = (s: string) => s.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase())
const css = (style: NonNullable<Props<Element>["style"]>) =>
  Object.entries(style)
    .filter(([, v]) => v !== undefined)
    .map(
      ([k, v]) =>
        kebab(k) +
        ":" +
        (typeof v === "number" && /^(?:minHeight|height|width|top|left|right|bottom)$/.test(k)
          ? v + "px"
          : v),
    )
    .join(";")

function children(h: Html.H<Message>, path: string, items: Content): View.Children<Message, never> {
  const nodes: Array<View.Children<Message, never>[number]> = []
  function append(item: Content, key: string) {
    if (typeof item === "function") {
      const child = item(h, key)
      if (Array.isArray(child)) nodes.push(...child)
      else nodes.push(child as (typeof nodes)[number])
    } else if (Array.isArray(item)) {
      item.forEach((nested, i) => append(nested, key + "." + i))
    } else if (typeof item === "string" || typeof item === "number") nodes.push(String(item))
  }
  append(items, path)
  return nodes
}
export function Fragment({ children: items }: { children?: Content }): Markup {
  return (h, path) => children(h, path, items)
}
export function jsx(
  tag: string | ((props: Props<Element>) => Markup | null),
  props: Props<Element>,
  key?: string | number,
): Markup {
  if (typeof tag === "function") {
    const render = tag(props)
    return (h, path) => render?.(h, key === undefined ? path : keyed(path, key))
  }
  return (h, path) => {
    let el = h.el(tag)
    if (key !== undefined) {
      el = el.key(String(key))
      path = keyed(path, key)
    }
    for (const [name, value] of Object.entries(props)) {
      if (value == null || name === "children" || name === "key") continue
      if (name === "ref") el = el.onMount(BindElement({ ref: value as Ref }))
      else if (name.startsWith("on") && typeof value === "function") {
        // Retain DOM events for FormData, pointer capture, IME, selection and scrolling.
        const event =
          name === "onChange" && tag !== "select" && props.type !== "file"
            ? "input"
            : name.slice(2).toLowerCase()
        el = el.prop("on" + event, value)
      } else if (name === "style") el = el.prop("style", css(props.style!))
      else if (name === "defaultValue" && tag === "select")
        el = el.onMount(SelectDefault({ value: String(value) }))
      else if (name === "defaultValue" || (name === "value" && ["input", "select", "textarea"].includes(tag)))
        el = el.prop(name, String(value))
      else if (name === "checked" || name === "selected" || name === "modal")
        el = el.prop(name === "modal" ? "open" : name, name === "modal" ? "modal" : value)
      else {
        const attr =
          name === "className"
            ? "class"
            : name === "htmlFor"
              ? "for"
              : svgAttribute.test(name)
                ? kebab(name)
                : name
        const flag = typeof value === "boolean" && !/^(aria-|data-|spellCheck|draggable)/.test(name)
        if (!flag || value) el = el.attr(attr, flag ? "" : String(value))
      }
    }
    return props.children == null ? el : el.children(...children(h, path, props.children))
  }
}
function keyed(path: string, key: string | number) {
  return path.replace(/\.\d+$/, "") + "[" + encodeURIComponent(String(key)) + "]"
}
export const jsxs = jsx
export const jsxDEV = jsx

export function contentRoot(h: Html.H<Message>, view: Markup | null): View.Content<Message> {
  const result = view?.(h, "root")
  if (!result || typeof result === "string") return h.text(result || "")
  if (Array.isArray(result))
    return h.div.class("view-fragment").children(result as View.Children<Message, never>)
  return result as View.Content<Message>
}
