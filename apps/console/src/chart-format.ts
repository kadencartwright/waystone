import type { ValueFormat } from "@waystone/core/insights"
const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumSignificantDigits: 3 })
const currency = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" })
export function formatted(n: number, format?: ValueFormat, short = false) {
  const text = short ? compact.format(n) : n.toLocaleString()
  if (format === "percent") return text + "%"
  if (format === "usd") return short ? "$" + text : currency.format(n)
  if (format === "duration") {
    const unit = Math.abs(n) >= 3600 ? 3600 : Math.abs(n) >= 60 ? 60 : 1
    return (
      (n / unit).toLocaleString(undefined, { maximumFractionDigits: 2 }) +
      (unit === 3600 ? " h" : unit === 60 ? " min" : " s")
    )
  }
  return text
}
