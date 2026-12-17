import { mkdir, rm, writeFile } from "node:fs/promises"

// Run by the stack once every Worker has an address.
const read = (name: string) => process.env[name] ?? ""
await mkdir(".local", { recursive: true, mode: 0o700 })
await writeFile(
  `.local/target.${read("TRIAL_MODE")}.json`,
  JSON.stringify(
    {
      mode: read("TRIAL_MODE"),
      ingest: new URL(read("TRIAL_INGEST")).origin,
      flags: new URL(read("TRIAL_FLAGS")).origin,
      probe: new URL(read("TRIAL_PROBE")).origin,
      warehouse: read("TRIAL_WAREHOUSE"),
      sql: read("TRIAL_SQL"),
      at: new Date().toISOString(),
    },
    null,
    2,
  ) + "\n",
)
const token = `.local/sql-token.${read("TRIAL_MODE")}`
await rm(token, { force: true })
await writeFile(token, read("TRIAL_SQL_TOKEN"), { mode: 0o600, flag: "wx" })
