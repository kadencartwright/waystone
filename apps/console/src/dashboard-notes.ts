import type { UI, Child } from "./view"

// Render a small Markdown subset as plain text. No raw HTML, inline styles or executable URLs.
function Inline<M>(h: UI<M>, line: string) {
  const tokens = line.split(/(\*\*[^*]+\*\*|\*[^*]+\*|\x60[^\x60]+\x60|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g)
  return tokens.map((token, i) => {
    if (i % 2 === 0) return token
    if (token.startsWith("**")) return h.strong.key(String(i)).children(token.slice(2, -2))
    if (token.startsWith("*")) return h.em.key(String(i)).children(token.slice(1, -1))
    if (token.startsWith("[")) {
      const middle = token.indexOf("](")
      return h.a
        .attr("href", token.slice(middle + 2, -1))
        .attr("target", "_blank")
        .attr("rel", "noopener noreferrer")
        .key(String(i))
        .children(token.slice(1, middle))
    }
    return h.code.key(String(i)).children(token.slice(1, -1))
  })
}

export function DashboardNote<M>(h: UI<M>, { text }: { text: string }) {
  return h.div.class("dashboard-note").children(
    text.split(/\r?\n/).flatMap<Child<M>>((line, i) => {
      if (/^-{3,}\s*$/.test(line)) return h.hr.key(String(i))
      if (/^#{1,3} /.test(line)) return h.h3.key(String(i)).children(Inline(h, line.replace(/^#+ /, "")))
      if (/^[-*] /.test(line)) return h.div.key(String(i)).children("• ", Inline(h, line.slice(2)))
      return [...Inline(h, line), h.br]
    }),
  )
}
