// What the trial has used so far, at list price and ignoring every monthly
// allowance. The account's real bill is lower. A run stops at its budget.
// Prices: Cloudflare's pricing pages, read on 2026-12-15.
export const prices = {
  workerRequest: 0.3 / 1e6,
  objectRequest: 0.15 / 1e6,
  // Pipeline transform and Iceberg sink, per uncompressed GB.
  streamGB: 0.04 + 0.06,
  scanGB: 0.0025,
}
const MIN_SCAN = 10_000_000

export type Usage = {
  workerRequests: number
  objectRequests: number
  streamBytes: number
  queries: number
  scannedBytes: number
  billedScanBytes: number
}

export const cost = (
  u: Pick<Usage, "workerRequests" | "objectRequests" | "streamBytes" | "billedScanBytes">,
) =>
  u.workerRequests * prices.workerRequest +
  u.objectRequests * prices.objectRequest +
  (u.streamBytes / 1e9) * prices.streamGB +
  (u.billedScanBytes / 1e9) * prices.scanGB

export class OverBudget extends Error {}

export class Meter {
  readonly usage: Usage = {
    workerRequests: 0,
    objectRequests: 0,
    streamBytes: 0,
    queries: 0,
    scannedBytes: 0,
    billedScanBytes: 0,
  }
  constructor(readonly limitUsd: number) {}

  get usd() {
    return cost(this.usage)
  }

  add(used: Partial<Usage>) {
    for (const [key, value] of Object.entries(used)) this.usage[key as keyof Usage] += value
    if (this.usd > this.limitUsd)
      throw new OverBudget(
        `Stopped: estimated use of $${this.usd.toFixed(2)} passed --max-usd ${this.limitUsd}`,
      )
  }

  // A query that does not report its scan is charged the minimum.
  query(bytes: number | null) {
    this.add({
      queries: 1,
      scannedBytes: bytes ?? 0,
      billedScanBytes: Math.max(MIN_SCAN, bytes ?? 0),
    })
  }
}
