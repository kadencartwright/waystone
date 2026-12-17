import { randomBytes } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parseArgs, parseEnv } from "node:util"
import { trialKeys } from "../src/keys.ts"
import { runAlchemy, stage } from "./alchemy.ts"
import { Trial, type Target } from "./context.ts"
import { Meter } from "./meter.ts"
import { faults } from "./phases/faults.ts"
import { fold } from "./phases/fold.ts"
import { later, latency } from "./phases/latency.ts"
import { load } from "./phases/load.ts"
import { privacy } from "./phases/privacy.ts"
import { queries } from "./phases/queries.ts"
import { repeats } from "./phases/repeats.ts"
import { replicas } from "./phases/replicas.ts"
import { scale, settled } from "./phases/scale.ts"
import { commit, smoke } from "./phases/smoke.ts"
import { plan, printPlan } from "./plan.ts"
import { Report } from "./report.ts"
import * as sizes from "./sizes.ts"
import { RunState } from "./state.ts"

const usage = `pnpm trial <command>
  init                 Create .local/trial.env with a new random secret.
  plan [--live]        Show the phases, how long they take and what they cost.
  up --live            Deploy the trial stack to Cloudflare. Billable.
  run [phase...]       Run every phase, or the named ones, against the local stack.
      --live           Run against Cloudflare. Billable.
      --run <id>       Continue an earlier run.
      --max-usd <n>    Stop once the estimated use passes this. Default 10.
  down --live          Destroy the deployment and check that it is gone.`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { live: { type: "boolean" }, run: { type: "string" }, "max-usd": { type: "string" } },
})
const [command, ...names] = positionals
const mode = values.live ? "live" : "local"
const secrets = ".local/trial.env"
const targetFile = `.local/target.${mode}.json`
const sqlTokenFile = `.local/sql-token.${mode}`

const phases: Record<string, (t: Trial, state: RunState) => Promise<void>> = {
  smoke,
  commit,
  latency,
  queries,
  fold,
  faults,
  privacy,
  replicas,
  load,
  scale,
  repeats,
  later: async (t, state) => {
    await later(t, state)
    await settled(t, state)
  },
}

function environment() {
  if (!existsSync(secrets)) throw new Error("Run `pnpm trial init` first")
  return parseEnv(readFileSync(secrets, "utf8"))
}

function init() {
  if (existsSync(secrets)) throw new Error(secrets + " already exists")
  mkdirSync(".local", { recursive: true, mode: 0o700 })
  writeFileSync(
    secrets,
    `TRIAL_SECRET=${randomBytes(32).toString("hex")}\nBASIN_CATALOG_TOKEN=\nBASIN_SQL_TOKEN=\n`,
    { mode: 0o600, flag: "wx" },
  )
  console.log(`Created ${secrets}. A live stack makes its own Basin tokens unless you set them there.`)
}

// Tokens the stack makes stop working on their own a few days after the last
// `up`. A deployment during the load phase keeps the date, and so the tokens.
function renewTokens() {
  environment()
  const expires = new Date(Date.now() + 4 * 86_400_000).toISOString().replace(/\.\d+Z$/, "Z")
  const kept = readFileSync(secrets, "utf8").replace(/^TRIAL_TOKENS_EXPIRE=.*\n?/m, "")
  writeFileSync(secrets, `${kept.replace(/\n*$/, "\n")}TRIAL_TOKENS_EXPIRE=${expires}\n`)
}

// Whether Cloudflare still accepts the SQL token. The warehouse is named after
// the account.
async function tokenWorks(target: Target, token: string) {
  const account = target.warehouse.slice(0, 32)
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/tokens/verify`, {
    headers: { authorization: "Bearer " + token },
    signal: AbortSignal.timeout(15_000),
  })
  return response.ok
}

function liveOnly() {
  if (mode !== "live") throw new Error(`\`${command}\` acts on Cloudflare. Add --live if you mean it`)
}

async function run() {
  if (!existsSync(targetFile))
    throw new Error(mode === "live" ? "Deploy with `pnpm trial up --live` first" : "Start `pnpm local` first")
  const target = JSON.parse(readFileSync(targetFile, "utf8")) as Target
  const local = [target.ingest, target.flags, target.probe].every((url) =>
    ["127.0.0.1", "localhost"].includes(new URL(url).hostname),
  )
  if (local !== (mode === "local")) throw new Error(targetFile + " does not match the requested mode")
  const env = environment()
  const keys = trialKeys(env.TRIAL_SECRET ?? "")
  const limit = Number(values["max-usd"] ?? 10)
  if (!(limit > 0)) throw new Error("--max-usd must be a positive number")
  const wanted = names.length ? names : Object.keys(phases).filter((name) => name !== "later")
  for (const name of wanted) if (!phases[name]) throw new Error("Unknown phase " + name)

  // IDs end up in LIKE patterns, so keep wildcards out of them.
  const id = values.run ?? "r" + Date.now().toString(36)
  if (!/^[a-z0-9]{2,20}$/.test(id)) throw new Error("Invalid run ID")
  const directory = join(".local", "runs", mode + "-" + id)
  if (values.run && !existsSync(directory)) throw new Error("No such run: " + directory)
  const report = new Report(directory, mode)
  const state = new RunState(directory)
  const meter = new Meter(limit)
  const trial = new Trial(target, keys, readFileSync(sqlTokenFile, "utf8"), sizes[mode], meter, report, id)
  console.log(`Run ${id} against the ${mode} stack. Results in ${directory}`)
  for (const name of wanted) {
    console.log("\n" + name)
    const start = Date.now()
    const spent = meter.usd
    const before = report.failures
    try {
      await phases[name](trial, state)
    } catch (error) {
      report.check(name, "the phase runs to the end", false, "no error", String(error).slice(0, 400))
      if (meter.usd > limit) break
    } finally {
      report.done(name, (Date.now() - start) / 60_000, meter.usd - spent, meter.usage)
    }
    if (name === "smoke" && report.failures > before) {
      console.log("\nThe deployment is not working. The other phases would only repeat that.")
      break
    }
  }
  console.log(`\nEstimated use: $${meter.usd.toFixed(2)}. Report: ${report.write()}`)
  if (report.failures) process.exitCode = 1
}

async function down() {
  const target = existsSync(targetFile) ? (JSON.parse(readFileSync(targetFile, "utf8")) as Target) : undefined
  const code = await runAlchemy("destroy")
  if (code !== 0)
    throw new Error("Alchemy could not destroy everything. Nothing was forgotten: run this again")
  const left: string[] = []
  for (const url of target ? [target.ingest + "/health", target.flags, target.probe] : []) {
    const response = await fetch(url, { signal: AbortSignal.timeout(15_000) }).catch(() => undefined)
    if (response?.ok) left.push(url)
  }
  const given = Boolean(environment().BASIN_SQL_TOKEN?.trim())
  if (target && !given && existsSync(sqlTokenFile))
    if (await tokenWorks(target, readFileSync(sqlTokenFile, "utf8"))) left.push("the SQL token")
  const state = ".alchemy/state/WaystoneTrial/" + stage
  if (existsSync(state)) left.push(...readdirSync(state).map((file) => join(state, file)))
  if (left.length) throw new Error("Still there: " + left.join(", "))
  rmSync(targetFile, { force: true })
  rmSync(sqlTokenFile, { force: true })
  console.log("Destroyed. No Worker answers and Alchemy tracks nothing more.")
  if (given) console.log("You supplied the Basin tokens, so revoke them by hand.")
}

try {
  if (command === "init") init()
  else if (command === "plan") printPlan(plan(sizes[mode]))
  else if (command === "up") {
    liveOnly()
    renewTokens()
    process.exitCode = (await runAlchemy("deploy")) ?? 1
  } else if (command === "run") await run()
  else if (command === "down") {
    liveOnly()
    await down()
  } else {
    console.log(usage)
    if (command) process.exitCode = 1
  }
} catch (error) {
  console.error((error as Error).message)
  process.exitCode = 1
}
