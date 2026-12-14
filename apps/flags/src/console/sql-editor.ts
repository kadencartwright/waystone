import type { UI } from "./view"
import { Component, Mount } from "@effect/ui"
import { Effect, Schema } from "effect"
import { sqlTokens } from "./sql-tokens"
import "./sql-editor.css"

function highlight<M>(h: UI<M>, sql: string) {
  return sqlTokens(sql).map(({ kind, text }, index) =>
    kind
      ? h.span
          .class("sql-" + kind)
          .key(String(index))
          .children(text)
      : text,
  )
}

export function SqlText<M>(h: UI<M>, { sql }: { sql: string }) {
  return h.pre.class("sql-source").children(highlight(h, sql))
}

type Props<M> = {
  label: string
  value: string
  change: (sql: string) => M
  shortcut?: boolean
  required?: boolean
  readOnly?: boolean
  rows: number
  placeholder?: string
}

const SyncEditor = Mount.make(
  "SyncEditor",
  { args: { shortcut: Schema.Boolean } },
  (field: HTMLTextAreaElement, { shortcut }) => {
    const sync = () => {
      const paint = field.previousElementSibling
      if (!paint) return
      paint.scrollTop = field.scrollTop
      paint.scrollLeft = field.scrollLeft
    }
    const submit = (event: KeyboardEvent) => {
      if (shortcut && !event.isComposing && event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
        event.preventDefault()
        field.form?.requestSubmit()
      }
    }
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        sync()
        field.addEventListener("scroll", sync)
        field.addEventListener("keydown", submit)
      }),
      () => Effect.never,
      () =>
        Effect.sync(() => {
          field.removeEventListener("scroll", sync)
          field.removeEventListener("keydown", submit)
        }),
    ).pipe(Effect.as(Component.noop))
  },
)
// The textarea owns selection, undo, IME and form validation. The inert
// layer below it mirrors scrolling, including a blank final line.
export function SqlEditor<M>(
  h: UI<M>,
  { label, value, change, shortcut = false, required, readOnly, rows, placeholder }: Props<M>,
) {
  return h.label(
    label,
    h.span.class("sql-editor").children(
      h.span
        .class("sql-source")
        .attr("aria-hidden", "true")
        .children(highlight(h, value), value.endsWith("\n") && "\n"),
      h.textarea
        .attr("aria-label", label)
        .attr("name", "sql")
        .class("studio-sql")
        .value(value)
        .attr("rows", String(rows))
        .attr("spellcheck", "false")
        .attr("autocapitalize", "off")
        .attr("autocorrect", "off")
        .attr("maxlength", "16384")
        .attr("required", required ? "" : undefined)
        .attr("readonly", readOnly ? "" : undefined)
        .attr("placeholder", placeholder)
        .on("input", ({ value }) => change(value))
        .onMount(SyncEditor({ shortcut })),
    ),
  )
}
