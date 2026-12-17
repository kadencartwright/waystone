import { createHmac } from "node:crypto"

// One project per phase, so that no phase counts another phase's rows.
export const projects = [
  "smoke",
  "commit",
  "latency",
  "queries",
  "fold",
  "faults",
  "privacy",
  "load",
  "replicas",
] as const
// The scale phase writes straight to the streams. Its project is unknown to
// ingestion, so the hourly fold leaves its waiting facts alone.
export type ProjectName = (typeof projects)[number]

// Every credential of a trial comes from one random secret. The stack and the
// harness derive the same values, so nothing has to be copied between them.
export function trialKeys(secret: string) {
  if (!/^[0-9a-f]{64}$/.test(secret)) throw new Error("Run `pnpm trial init` to create TRIAL_SECRET")
  const derive = (label: string) => createHmac("sha256", secret).update(label).digest("hex")
  const project = (id: string) => ({
    id,
    key: derive(id + ":public"),
    adminKey: derive(id + ":admin"),
    bridgeKey: derive(id + ":bridge"),
    erasureKey: derive(id + ":erasure"),
    requireSignedIdentity: true,
  })
  return {
    admin: derive("flags:admin"),
    unit: derive("flags:unit"),
    probe: derive("probe"),
    // Only the local lake accepts this one. Cloudflare issues the real token.
    localSql: derive("local:sql"),
    project,
  }
}
export type TrialKeys = ReturnType<typeof trialKeys>
