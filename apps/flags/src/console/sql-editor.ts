import { type UI, type DomEvent } from "./view"
import { sqlTokens } from "./sql-tokens"
import "./sql-editor.css"

function highlight(h: UI, sql: string) {
  return sqlTokens(sql).map(({ kind, text }, index) =>
    kind
      ? h.span
          .class("sql-" + kind)
          .key(String(index))
          .children(text)
      : text,
  )
}

export function SqlText(h: UI, { sql }: { sql: string }) {
  return h.pre.class("sql-source").children(highlight(h, sql))
}

type Props = {
  label: string
  value: string
  change: (sql: string) => void
  run?: () => void
  required?: boolean
  readOnly?: boolean
  rows: number
  placeholder?: string
}

// The textarea owns selection, undo, IME and form validation. The inert
// layer below it mirrors scrolling, including a blank final line.
export function SqlEditor(
  h: UI,
  { label, value, change, run, required, readOnly, rows, placeholder }: Props,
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
        .prop("oninput", (e: DomEvent<HTMLTextAreaElement>) => change(e.currentTarget.value))
        .prop("onscroll", (e: DomEvent<HTMLTextAreaElement>) => {
          const field = e.currentTarget
          const paint = field.previousElementSibling!
          paint.scrollTop = field.scrollTop
          paint.scrollLeft = field.scrollLeft
        })
        .prop("onkeydown", (e: DomEvent<HTMLTextAreaElement, globalThis.KeyboardEvent>) => {
          if (run && e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault()
            run()
          }
        }),
    ),
  )
}
