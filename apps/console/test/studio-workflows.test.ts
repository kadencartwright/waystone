import { HtmlLocator, HtmlPlay } from "@effect/ui/html/testing"
import { Locator, Story, TestHost } from "@effect/ui/testing"
import { Effect, Layer, Redacted } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { expect, it } from "vitest"
import type { StudioCatalog, StudioReview } from "@waystone/core/studio"
import { ConsoleApi, transport } from "../src/api"
import { DashboardEditor, SaveDashboard } from "../src/dashboard-editor"
import { StudioReviews } from "../src/studio-reviews"

const session = { env: "pilot", scope: "test" }
const now = 1_900_000_000_000
const board: StudioCatalog["dashboards"][number] = {
  title: "Activity",
  name: "activity",
  tiles: [{ id: "first", name: "report", version: 1, values: {}, chart: "table" }],
  version: 1,
  createdAt: now - 10_000,
}
const catalog: StudioCatalog = {
  admin: true,
  dashboards: [board],
  queries: [],
  tables: [],
  metrics: [],
  sources: [],
}

it("protects the submitted dashboard from late edits and unlocks the draft on failure", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const story = yield* Story.make(DashboardEditor, { session, catalog, draft: { board } })
      story.send({ _tag: "SubmittedDashboard" }).expectExact(SaveDashboard)
      const pending = story.model
      expect(pending.busy).toBe(true)
      expect(story.pending[0].command.args).toEqual({
        session,
        dashboard: { ...pending.data, tags: [] },
        expected: board.version,
      })
      story
        .send({ _tag: "UpdatedTags", tags: "late edit" })
        .send({ _tag: "SelectedDestination", name: "" })
        .send({ _tag: "ChangedLayoutTiles", tiles: [] })
        .send({ _tag: "CompletedReadToday", date: "2026-01-01" })
        .send({ _tag: "ClickedClose" })
        .send({ _tag: "SubmittedDashboard" })
      expect(story.model).toEqual(pending)
      story
        .resolve(SaveDashboard, { _tag: "FailedSaveDashboard", error: "Retry" })
        .send({ _tag: "UpdatedTags", tags: "after" })
      expect(story.model).toMatchObject({ busy: false, tags: "after", error: "Retry" })
    }).pipe(Effect.scoped),
  ))

const pendingReview: StudioReview = {
  id: "one",
  digest: "a",
  author: "Alice",
  createdAt: now - 1000,
  expiresAt: now + 1100,
  state: "pending",
  canReview: true,
  change: {
    op: "save",
    expected: 0,
    query: { name: "report", title: "Report", params: {}, ttlSeconds: 60, chart: "table", sql: "SELECT 1" },
  },
}
const approvedReview: StudioReview = {
  ...pendingReview,
  id: "two",
  createdAt: now - 2000,
  expiresAt: now + 3000,
  state: "approved",
  canReview: false,
  change: { op: "dashboard", expected: 1, dashboard: board },
  before: board,
}

function reviewHost(reviews: unknown[]) {
  const client = HttpClient.make((request) =>
    Effect.sync(() => HttpClientResponse.fromWeb(request, Response.json({ reviews }))),
  )
  return Layer.succeed(ConsoleApi, transport(client, Redacted.make("test"), "https://console.invalid")).pipe(
    Layer.provideMerge(TestHost.layer()),
    Layer.provideMerge(TestClock.layer()),
  )
}

it("expires open approval controls and the review queue at their respective deadlines", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(now)
      const play = yield* HtmlPlay.make(StudioReviews, { session })
      yield* play.expect(Locator.text("1 pending")).toExist()
      yield* play.click(HtmlLocator.role("button", { name: "Review" }))
      const approve = HtmlLocator.role("button", { name: "Approve" })
      yield* TestClock.adjust(1099)
      yield* play.expect(approve).toExist()
      yield* TestClock.adjust(1)
      yield* play.expect(approve).toBeAbsent()
      yield* play.expect(HtmlLocator.role("button", { name: "Reject" })).toBeAbsent()
      yield* play.expect(Locator.text("0 pending")).toExist()
      yield* play.expect(Locator.text("approved")).toExist()
      yield* TestClock.adjust(1900)
      yield* play.expect(Locator.text("approved")).toBeAbsent()
    }).pipe(Effect.provide(reviewHost([pendingReview, approvedReview])), Effect.scoped),
  ))

it("rejects incomplete review actions before displaying them", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const play = yield* HtmlPlay.make(StudioReviews, { session })
      yield* play.expect(HtmlLocator.role("alert")).toHaveText("Unexpected response from the server.")
      yield* play.expect(HtmlLocator.role("button", { name: "Review" })).toBeAbsent()
    }).pipe(Effect.provide(reviewHost([{ ...pendingReview, change: { op: "save" } }])), Effect.scoped),
  ))
