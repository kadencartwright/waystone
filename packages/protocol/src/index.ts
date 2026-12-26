// Internal wire contracts. The receiving Worker validates the wire independently.
export type CaptureRow = {
  uuid: string
  event: string
  distinct_id: string
  timestamp: number
  properties: Record<string, unknown>
  source: "server" | "browser"
  subject: string
}
export type Fact = {
  project_id: string
  fact_id: string
  kind: "exposure" | "outcome" | "release"
  subject: string
  unit: string
  flag: string
  variant: string
  experiment: string
  metric: string
  event_uuid: string
  source: string
  design: string
  detail: string
  version: number
  occurred_at_ms: number
  value: number
}
export { schemas, scopeKey, change } from "@waystone/alchemy-product/Contracts"
export { foldLinks, reduceTraits, Identity } from "@waystone/alchemy-product/Identity"
