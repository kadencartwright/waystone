import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Story } from "@effect/ui/testing"
import { Effect, Layer } from "effect"
import { expect, it } from "vitest"
import { ConsoleApi } from "../src/api"
import { ConfigEditor, Review, ReviewEvents, ReviewMessage, SaveRelease } from "../src/releases"

const current = { version: 4, config: { flags: [], segments: {} } }
const draft = { ...current.config, analytics: { sampleRate: 500, retentionDays: 7 } }
const session = { env: "pilot", scope: "test" }
const props = { session, current, draft, requestApproval: true }

it("keeps an invalid draft in the editor and emits a validated replacement after correction", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const scene = yield* HtmlScene.make(ConfigEditor, {
        config: current.config,
        editing: true,
        editable: true,
      })
      const input = HtmlLocator.role("textbox", { name: "Configuration JSON" })
      scene
        .type(input, "{")
        .click("Save draft")
        .expect(HtmlLocator.role("alert"))
        .toExist()
        .expect(input)
        .toHaveValue("{")
        .type(input, JSON.stringify(draft))
        .click("Save draft")
        .emitted({ _tag: "Saved", config: draft })
    }).pipe(Effect.scoped),
  ))

it("recovers from a release command defect, hides internal details and allows a retry", () => {
  const broken = Layer.succeed(ConsoleApi, {
    request: () => Effect.die(new Error("internal detail")),
    post: () => Effect.die("unexpected Studio request"),
    read: () => () => Effect.die(new Error("internal detail")),
    run: () => () => Effect.die("unexpected Studio request"),
  })
  return Effect.runPromise(
    Effect.gen(function* () {
      const story = yield* Story.make(Review, props)
      const submit = ReviewMessage.SubmittedRelease({ message: "  Enable sampling  " })
      const args = {
        session,
        config: draft,
        version: current.version,
        requestApproval: true,
        message: "Enable sampling",
      }
      story.send(submit).expectExact(SaveRelease)
      expect(story.pending[0].command.args).toEqual(args)
      const failed = yield* SaveRelease.make(args).effect
      expect(failed).toEqual(ReviewMessage.FailedSaveRelease({ reason: "Something went wrong. Try again." }))
      story.resolve(SaveRelease, failed)
      expect(story.model).toEqual({ saving: false, error: "Something went wrong. Try again." })
      story
        .send(submit)
        .expectExact(SaveRelease)
        .resolve(SaveRelease, ReviewMessage.SucceededSaveRelease({ snapshot: null }))
        .emitted(ReviewEvents.Submitted())
      expect(story.model).toEqual({ saving: false, error: "" })
    }).pipe(Effect.provide(SaveRelease.layer.pipe(Layer.provide(broken))), Effect.scoped),
  )
})
