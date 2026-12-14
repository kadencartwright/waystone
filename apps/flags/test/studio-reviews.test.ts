import { expect, it, vi } from "vitest"
import type { ReviewAction, StudioChange } from "@waystone/core/studio"
import { review } from "../src/worker/studioReviews.ts"

it("revalidates pinned models and enforces expiry even on a previously approved change", () => {
  const rows = new Map<string, unknown>()
  const kv = {
    get: (k: string) => structuredClone(rows.get(k)),
    put: (k: string, v: unknown) => rows.set(k, structuredClone(v)),
  } as unknown as SyncKvStorage
  const change: StudioChange = {
    op: "save",
    expected: 0,
    query: {
      name: "report",
      title: "Report",
      params: {},
      chart: "number",
      sql: "SELECT count(*) AS value FROM paid",
      ttlSeconds: 0,
    },
  }
  const publish = vi.fn(() => ({ version: 1 }))
  let dependency = 1
  const run = (action: ReviewAction, id: string, now: number) =>
    review(
      kv,
      "pilot",
      { id, name: id, role: "admin" },
      action,
      now,
      (c) => ({ change: c, dependencies: { paid: dependency } }),
      publish,
    )
  const staged = run({ op: "studioPropose", change }, "author", 0)
  if (!("digest" in staged)) throw Error("Expected a proposal")
  const { digest, id, expiresAt } = staged
  run({ op: "studioReview", id, digest, approve: true }, "other", 1)
  const apply = { op: "studioApply" as const, id, digest, idempotencyKey: "attempt-123" }
  dependency = 2
  expect(() => run(apply, "author", 2)).toThrow("Dependencies changed")
  dependency = 1
  expect(() => run(apply, "author", expiresAt)).toThrow("unexpired")
  expect(publish).not.toHaveBeenCalled()
})
