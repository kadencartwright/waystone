import { type relay, releaseChoices } from "./Intent.ts"
import * as Domain from "@alchemy.run/domain"
import * as S from "effect/Schema"
import * as Effect from "effect/Effect"
export * from "./Intent.ts"

const proposal = { id: S.String, author: S.String, version: S.Int, evidence: S.String }
const confirmation = { id: S.String, reviewer: S.String, version: S.Int, evidence: S.String }
export class Proposed extends Domain.Event("Proposed", proposal) {}
export class Confirmed extends Domain.Event("Confirmed", confirmation) {}
export class Propose extends Domain.Command("Propose", { input: proposal, events: [Proposed] }) {}
// Only the trusted primary relay can submit confirmation. Excluded from the API.
export class Confirm extends Domain.Command("Confirm", { input: confirmation, events: [Confirmed] }) {}
const state = S.Struct({ status: S.String, author: S.String, version: S.Int, evidence: S.String })
const initial = { status: "empty", author: "", version: 0, evidence: "" }
const evolve = {
  Proposed: (_: typeof initial, e: Proposed) => ({
    status: "pending",
    author: e.author,
    version: e.version,
    evidence: e.evidence,
  }),
  Confirmed: (s: typeof initial, e: Confirmed) => ({ ...s, status: "published", version: e.version }),
}
export class Review extends Domain.Aggregate("Review", {
  id: S.String,
  state,
  initial,
  commands: [Propose, Confirm],
  keyOf: (c) => c.id,
  decide: {
    Propose: (s, c) =>
      Effect.succeed(
        s.status === "empty"
          ? [Proposed.make({ id: c.id, author: c.author, version: c.version, evidence: c.evidence })]
          : [],
      ),
    Confirm: (s, c) =>
      Effect.succeed(
        s.status === "pending" &&
          c.reviewer !== s.author &&
          c.evidence === s.evidence &&
          c.version === s.version + 1
          ? [Confirmed.make({ id: c.id, reviewer: c.reviewer, version: c.version, evidence: c.evidence })]
          : [],
      ),
  },
  evolve,
}) {}
export class ReviewStatus extends Domain.View("ReviewStatus", {
  from: [Review],
  key: Review,
  state,
  initial,
  evolve,
}) {}
export class Governance extends Domain.Model("Governance", { aggregates: [Review], views: [ReviewStatus] }) {}
export class GovernanceApi extends Domain.Api("GovernanceApi", {
  model: Governance,
  commands: ["Propose"],
  views: ["ReviewStatus"],
  streams: [],
  queries: [],
}) {}

export const Release = {
  choices: releaseChoices,
  propose<T>(study: T) {
    const evidence = JSON.stringify(study)
    return {
      requireIndependentReview: () => ({
        study,
        evidence,
        command: (id: string, author: string, version: number) =>
          Propose.make({ id, author, version, evidence }),
        confirm: (receipt: Awaited<ReturnType<typeof relay>>) => {
          if (receipt.evidence !== evidence) throw Error("Changed release evidence")
          return Confirm.make(receipt)
        },
      }),
    }
  },
}
