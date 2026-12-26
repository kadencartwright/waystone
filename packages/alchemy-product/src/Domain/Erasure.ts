import type { Vault } from "@alchemy.run/domain/Vault"
export type ErasureStage =
  "blocked" | "operationally_purged" | "current_lake_rewritten" | "historical_verified"
type Step = (subject: string) => Promise<void>
export type ErasurePlan = {
  load: (subject: string) => Promise<ErasureStage | undefined>
  checkpoint: (subject: string, stage: ErasureStage) => Promise<void>
  block: Step
  purge: Step
  shred?: Step
  rewriteCurrent?: Step
  verifyHistory?: (
    subject: string,
  ) => Promise<
    | { kind: "physical"; remainingCopies: number; allSnapshotsScanned: boolean }
    | { kind: "denials" | "shredded" }
  >
}
/** Serialize per subject and make steps idempotent. A crash may replay an uncheckpointed step. */
export const Subject = {
  vault(
    vault: Pick<Vault["Service"], "shred">,
    run: (effect: ReturnType<Vault["Service"]["shred"]>) => Promise<void>,
  ): Step {
    return (subject) => run(vault.shred(subject))
  },
  async erase(subject: string, plan: ErasurePlan): Promise<ErasureStage> {
    if (!subject) throw Error("Missing subject")
    const checkpoint = async (next: ErasureStage) => {
      await plan.checkpoint(subject, next)
      return next
    }
    let stage = await plan.load(subject)
    if (!stage) {
      await plan.block(subject)
      stage = await checkpoint("blocked")
    }
    if (stage === "blocked") {
      await plan.purge(subject)
      await plan.shred?.(subject)
      stage = await checkpoint("operationally_purged")
    }
    if (stage === "operationally_purged" && plan.rewriteCurrent) {
      await plan.rewriteCurrent(subject)
      stage = await checkpoint("current_lake_rewritten")
    }
    if (stage === "current_lake_rewritten" && plan.verifyHistory) {
      const proof = await plan.verifyHistory(subject)
      if (proof.kind === "physical" && proof.allSnapshotsScanned === true && proof.remainingCopies === 0)
        stage = await checkpoint("historical_verified")
    }
    return stage
  },
}
