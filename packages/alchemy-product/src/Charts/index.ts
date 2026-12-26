export type Point = { label: string; value: number }
export function formatValue(value: number, format: "number" | "percent" | "usd" | "duration" = "number") {
  if (!Number.isFinite(value)) return "—"
  if (format === "duration") return Math.floor(value / 60) + "m " + Math.floor(value % 60) + "s"
  return (
    new Intl.NumberFormat("en-US", {
      maximumFractionDigits: 2,
      ...(format === "usd" ? { style: "currency", currency: "USD" } : {}),
    }).format(value) + (format === "percent" ? "%" : "")
  )
}
export const escapeText = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
function svg(title: string, height: number, content: string) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 480 ${height}" role="img" font-family="system-ui" font-size="12" fill="currentColor"><title>${escapeText(title)}</title>${content || '<text x="16" y="28">No data</text>'}</svg>`
}
function bounds(data: readonly Point[]) {
  let min = 0,
    max = 0
  for (const { value } of data) {
    if (!Number.isFinite(value)) throw Error("Invalid chart value")
    min = Math.min(min, value)
    max = Math.max(max, value)
  }
  return { min, max }
}
export function renderTrendSvg(data: readonly Point[], title = "Trend") {
  const { min, max } = bounds(data)
  const points = data.map(({ value, label }, i) => ({
    x: data.length === 1 ? 240 : 36 + (408 * i) / (data.length - 1),
    y: 16 + (140 * (max - value)) / (max - min || 1),
    tip: escapeText(label) + " · " + formatValue(value),
  }))
  return svg(
    title,
    196,
    points.length
      ? `<polyline points="${points.map((p) => p.x + "," + p.y).join(" ")}" fill="none" stroke="#2874cd" stroke-width="2"/>` +
          points
            .map(
              (p) => `<circle cx="${p.x}" cy="${p.y}" r="3" fill="#2874cd"><title>${p.tip}</title></circle>`,
            )
            .join("") +
          `<text x="8" y="184">${escapeText(data[0].label)}</text><text x="472" y="184" text-anchor="end">${escapeText(data.at(-1)!.label)}</text>`
      : "",
  )
}
export function renderFunnelSvg(data: readonly Point[], title = "Funnel") {
  const { min, max } = bounds(data)
  if (min < 0) throw Error("Invalid funnel count")
  return svg(
    title,
    Math.max(44, data.length * 40),
    data
      .map(({ label, value }, i) => {
        const width = (270 * value) / (max || 1)
        return `<g transform="translate(0 ${i * 40})"><rect x="${270 - width / 2}" y="4" width="${width}" height="32" rx="3" fill="#2874cd"/><text x="8" y="24">${escapeText(label)}</text><text x="472" y="24" text-anchor="end">${formatValue(value)}</text></g>`
      })
      .join(""),
  )
}
export function DashboardEmbedView(
  tiles: readonly { title: string; kind: "trend" | "funnel"; data: readonly Point[] }[],
) {
  return tiles
    .map(
      (t) =>
        `<figure><figcaption>${escapeText(t.title)}</figcaption>${(t.kind === "trend" ? renderTrendSvg : renderFunnelSvg)(t.data, t.title)}</figure>`,
    )
    .join("")
}
