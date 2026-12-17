import { randomBytes } from "node:crypto"
import { open, readFile, unlink } from "node:fs/promises"
import { join } from "node:path"
import { parseEnv } from "node:util"
import { environment, parseBridges } from "@waystone/protocol/bridges"
import { parseProjects } from "../apps/ingest/src/config.ts"

const secret = () => randomBytes(32).toString("hex")
const path = (root, app) => join(root, "apps", app, ".env")
const placeholder = "https://replace-with-ingest-origin.invalid"

export async function init(root, id) {
  if (!id || !environment.test(id))
    throw Error(
      "Supply an environment such as staging. Use 1–48 lowercase letters, digits or hyphens, starting with a letter.",
    )
  const bridgeKey = secret()
  const erasureKey = secret()
  const projects = [
    { id, key: secret(), adminKey: secret(), bridgeKey, erasureKey, requireSignedIdentity: true },
  ]
  const bridges = { [id]: { origin: placeholder, key: bridgeKey, erasureKey } }
  const files = [
    ["ingest", `ALCHEMY_STAGE=${id}\nBASIN_CATALOG_TOKEN=\nBASIN_SQL_TOKEN=\nPROJECTS='${JSON.stringify(projects)}'\n`],
    [
      "flags",
      `ALCHEMY_STAGE=${id}\nADMIN_TOKEN=${secret()}\nUNIT_SECRET=${secret()}\nWAYSTONE_BRIDGES='${JSON.stringify(bridges)}'\nWAYSTONE_INGEST_WORKER=\nWAYSTONE_INGEST_DATABASE=\n`,
    ],
  ]
  const created = []
  try {
    for (const [app, value] of files) {
      const name = path(root, app)
      const file = await open(name, "wx", 0o600)
      created.push(name)
      try {
        await file.writeFile(value)
      } finally {
        await file.close()
      }
    }
  } catch (error) {
    await Promise.all(created.map((name) => unlink(name)))
    if (error.code === "EEXIST")
      throw Error("An app already has a .env file. Existing files were left unchanged.")
    throw error
  }
}

export function check(ingest, flags) {
  if (!ingest.ALCHEMY_STAGE || ingest.ALCHEMY_STAGE !== flags.ALCHEMY_STAGE)
    throw Error("Use matching Alchemy stages for this paired deployment")
  if (!ingest.BASIN_CATALOG_TOKEN?.trim()) throw Error("Set BASIN_CATALOG_TOKEN on ingestion")
  if (!ingest.BASIN_SQL_TOKEN?.trim()) throw Error("Set BASIN_SQL_TOKEN on ingestion")
  if (!flags.WAYSTONE_INGEST_WORKER?.trim())
    throw Error("Set WAYSTONE_INGEST_WORKER on flags to the deployed ingestion Worker name")
  if (!flags.WAYSTONE_INGEST_DATABASE?.trim())
    throw Error("Set WAYSTONE_INGEST_DATABASE on flags to the deployed ingestion database name")
  const projects = parseProjects(ingest.PROJECTS)
  const reserved = [
    flags.ADMIN_TOKEN,
    flags.UNIT_SECRET,
    ingest.BASIN_CATALOG_TOKEN,
    ingest.BASIN_SQL_TOKEN,
  ]
  if (
    reserved.slice(0, 2).some((k) => !k || !/^[!-~]{32,512}$/.test(k)) ||
    new Set(reserved).size !== reserved.length
  )
    throw Error("Provide independent deployment credentials")
  for (const p of projects)
    if ([p.key, p.adminKey, p.bridgeKey, p.erasureKey].some((k) => reserved.includes(k)))
      throw Error("Never reuse deployment credentials as project keys")
  const bridges = parseBridges(flags.WAYSTONE_BRIDGES, reserved)
  if (
    !bridges.size ||
    Buffer.byteLength(flags.WAYSTONE_BRIDGES) > 5000 ||
    Buffer.byteLength(ingest.PROJECTS) > 5000
  )
    throw Error("Supply an active bridge and keep each project registry within 5 KB")
  for (const [id, b] of bridges) {
    if (new URL(b.origin).hostname.endsWith(".invalid"))
      throw Error("Replace the ingestion origin placeholder")
    const p = projects.find((p) => p.id === id)
    if (!p?.requireSignedIdentity || p.bridgeKey !== b.key || p.erasureKey !== b.erasureKey)
      throw Error("Each bridge needs a matching signed-identity project ID and key")
  }
  if (projects.some((p) => p.bridgeKey && !bridges.has(p.id)))
    throw Error("A bridge-enabled project has no sender")
  return bridges.size
}

if (import.meta.main) {
  const [op, id] = process.argv.slice(2)
  const root = process.cwd()
  try {
    if (op === "init") {
      await init(root, id)
      console.log(
        "Created both app .env files. Set both Basin tokens, deploy ingestion, then set its Worker and database names and replace the origin placeholder. See docs/deploy.md.",
      )
    } else if (op === "check") {
      const read = async (app) => parseEnv(await readFile(path(root, app), "utf8"))
      const count = check(await read("ingest"), await read("flags"))
      console.log("Checked", count, "project connections locally. No network requests were made.")
    } else throw Error("Run pnpm run configure init staging or pnpm run configure check")
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
