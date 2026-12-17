import { spawn } from "node:child_process"
import { fileURLToPath } from "node:url"

const alchemy = fileURLToPath(new URL("../node_modules/.bin/alchemy", import.meta.url))

// A bucket that a destroy could not remove keeps its table definitions, and
// sinks refuse those. Another stage gets another bucket.
export const stage = process.env.TRIAL_STAGE || "trial"
if (!/^trial[a-z0-9]{0,8}$/.test(stage)) throw new Error("Name the stage trial, or trial and a suffix")

// Every command names the stage and the file of secrets, so none can reach a
// deployment that belongs to something else.
export function runAlchemy(command: "deploy" | "destroy", env: Record<string, string> = {}, quiet = false) {
  return new Promise<number | null>((resolve, reject) => {
    const child = spawn(
      alchemy,
      [command, "--stage", stage, "--env-file", ".local/trial.env", "--yes", "--no-input"],
      {
        stdio: quiet ? "ignore" : "inherit",
        env: { ...process.env, ALCHEMY_TELEMETRY_DISABLED: "1", ALCHEMY_DISABLE_VERSION_CHECK: "1", ...env },
      },
    )
    child.once("exit", resolve).once("error", reject)
  })
}
