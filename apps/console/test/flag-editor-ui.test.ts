import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Effect } from "effect"
import { describe, it } from "vitest"
import { FlagEditor } from "../src/editor"
import { newFlag } from "../src/draft"
import { draftVariant } from "../src/variant-form"
import { ConfirmFlagChange, VariantGrid } from "../src/variant-grid"

const empty = { flags: [], segments: {} }

describe("flag editor", () => {
  it("keeps invalid JSON editable and synchronizes corrected JSON with the settings tab", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const scene = yield* HtmlScene.make(FlagEditor, { config: empty, flag: newFlag(false) })
          const flag = { ...newFlag(false), key: "checkout" }
          const json = HtmlLocator.label("Flag JSON")
          scene
            .click(HtmlLocator.role("button", { name: "JSON" }))
            .type(json, "[]")
            .click(HtmlLocator.role("button", { name: "Settings" }))
            .expect(HtmlLocator.role("alert"))
            .toHaveText("Enter a flag object.")
            .expect(json)
            .toHaveValue("[]")
            .type(json, JSON.stringify(flag))
            .click(HtmlLocator.role("button", { name: "Settings" }))
            .expect(HtmlLocator.label("Flag key"))
            .toHaveValue("checkout")
            .click(HtmlLocator.role("button", { name: "Save draft" }))
            .emitted({ _tag: "Saved", config: { ...empty, flags: [flag] } })
        }),
      ),
    ))

  it("requires a traffic split before adding an experiment", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const scene = yield* HtmlScene.make(FlagEditor, { config: empty, flag: newFlag(false) })
          const variants = newFlag(false).variants.map((v) => draftVariant({ ...v, weight: 5000 }))
          scene
            .type(HtmlLocator.label("Flag key"), "checkout")
            .click(HtmlLocator.role("button", { name: "Experiment" }))
            .click(HtmlLocator.role("button", { name: "Set up experiment" }))
            .expect(HtmlLocator.role("alert"))
            .toHaveText(
              "In Settings, give at least two variants traffic. Every variant needs a positive weight.",
            )
            .click(HtmlLocator.role("button", { name: "Settings" }))
            .childEmit(VariantGrid, { _tag: "RequestedGrid", variants, variables: null })
            .click(HtmlLocator.role("button", { name: "Experiment" }))
            .click(HtmlLocator.role("button", { name: "Set up experiment" }))
            .expect(HtmlLocator.label("Variant to keep"))
            .toExist()
            .click(HtmlLocator.role("button", { name: "Save draft" }))
            .expect(HtmlLocator.role("alert"))
            .toHaveText("Set an experiment ID and primary event.")
        }),
      ),
    ))

  it("only applies a breaking payload conversion when confirmed", () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const variants = newFlag(false).variants.map((v) => draftVariant(v))
          const scene = yield* HtmlScene.make(VariantGrid, {
            existing: true,
            flagKey: "checkout",
            reserved: [],
            experiment: false,
            variants,
            variables: null,
          })
          scene
            .click(HtmlLocator.role("button", { name: "Use typed variables" }))
            .expectExact(ConfirmFlagChange)
            .resolve(ConfirmFlagChange, false)
            .expect(HtmlLocator.label("Value (JSON) for off"))
            .toHaveValue("false")
            .click(HtmlLocator.role("button", { name: "Use typed variables" }))
            .resolve(ConfirmFlagChange, true)
            .emitted({ _tag: "RequestedGrid", variables: [{ key: "checkout", type: "boolean" }], variants })
        }),
      ),
    ))
})
