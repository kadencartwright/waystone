import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { parseEnv } from "node:util"
import { check, init } from "./configure.mjs"

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "waystone-"))
  t.after(() => rm(root, { recursive: true, force: true }))
  const flags = join(root, "apps/flags")
  await mkdir(flags, { recursive: true })
  return { root, flags: join(flags, ".env") }
}
test("generates paired credentials, rejects short or mismatched keys, insecure origins and cross-project reuse", async (t) => {
  const files = await fixture(t)
  await init(files.root, "staging")
  const read = async (path) => parseEnv(await readFile(path, "utf8"))
  const flags = await read(files.flags)
  if (process.platform !== "win32") assert.equal((await stat(files.flags)).mode & 0o777, 0o600)
  assert.throws(() => check(flags), /CATALOG/)
  flags.BASIN_CATALOG_TOKEN = "local-only"
  assert.throws(() => check(flags), /BASIN_SQL_TOKEN/)
  flags.BASIN_SQL_TOKEN = "local-only-read"
  const { staging } = JSON.parse(flags.WAYSTONE_BRIDGES)
  const registry = (v, others = {}) => ({
    ...flags,
    WAYSTONE_BRIDGES: JSON.stringify({ staging: v, ...others }),
  })
  assert.equal(check(registry(staging)), 1)
  for (const bad of [
    { erasureKey: staging.key },
    { erasureKey: flags.UNIT_SECRET },
    { erasureKey: "x".repeat(44) },
    { key: "short" },
    { key: "a".repeat(44) },
    { key: flags.UNIT_SECRET },
    { origin: "http://ingest.example.com" },
    { origin: "https://ingest.example.com/path" },
  ])
    assert.throws(() => check(registry({ ...staging, ...bad })))
  assert.throws(() => check(registry(staging, { production: staging })))
})
test("never replaces an existing project or leaves half a pair behind", async (t) => {
  const files = await fixture(t)
  await writeFile(files.flags, "already here")
  await assert.rejects(init(files.root, "staging"), /unchanged/)
  assert.equal(await readFile(files.flags, "utf8"), "already here")
  await assert.rejects(init(files.root, "invalid\nvalue"))
})
