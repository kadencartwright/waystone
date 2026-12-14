import type { Json } from "./types.js"

export type ProductEvent = {
  uuid: string
  event: string
  properties?: Record<string, Json>
  timestamp?: number
  rendered?: { key: string; variant: string; version: number }[]
}
export type CaptureResult = {
  uuid: string
  duplicate: boolean
  enrolled: string[]
  credited: string[]
  warnings: string[]
}
