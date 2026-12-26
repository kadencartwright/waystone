import * as Domain from "@alchemy.run/domain"
import { Story } from "@alchemy.run/domain/Story"
import * as S from "effect/Schema"
import * as Effect from "effect/Effect"
import { Study, type Window } from "../Experiments.ts"

const fields = {
  unit: S.String,
  first: S.Int,
  activated: S.optionalKey(S.Int),
  converted: S.optionalKey(S.String),
}
const state = S.Struct(fields)
export class Recorded extends Domain.Event("Recorded", fields) {}
export class Observe extends Domain.Command("Observe", {
  input: {
    unit: S.String,
    id: S.String,
    kind: S.Literals(["render", "merge", "activation", "outcome"]),
    at: S.Int,
    received: S.Int,
  },
  events: [Recorded],
}) {}

/** Each stream is keyed by the original randomization unit, including after identity links. */
export function studyStory(window: Window) {
  const w = Study.window(window)
  class Unit extends Domain.Aggregate("EnrolledUnit", {
    id: S.String,
    state,
    initial: { unit: "", first: 0 },
    commands: [Observe],
    keyOf: (c) => c.unit,
    decide: {
      Observe: (s, c) => {
        if (c.kind === "render")
          return Effect.succeed(s.unit ? [] : [Recorded.make({ unit: c.unit, first: c.at })])
        if (!s.unit) return Effect.succeed([])
        const next = Study.observe(w, s, { ...c, kind: c.kind })
        return Effect.succeed(next === s ? [] : [Recorded.make(next)])
      },
    },
    evolve: {
      Recorded: (_, e) => ({
        unit: e.unit,
        first: e.first,
        ...(e.activated !== undefined && { activated: e.activated }),
        ...(e.converted && { converted: e.converted }),
      }),
    },
  }) {}
  class Model extends Domain.Model("StudyModel", { aggregates: [Unit] }) {}
  return { run: Story.make(Model), Unit }
}
