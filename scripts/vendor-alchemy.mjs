// Run after applying patches/alchemy-primitives.patch to the pinned checkout,
// initializing submodules/distilled and building the source workspace.
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { basename, resolve } from "node:path"
import { parseArgs } from "node:util"

const { values } = parseArgs({
  options: { source: { type: "string", default: resolve(import.meta.dirname, "../../alchemy-product") } },
})
const source = resolve(values.source)
const root = resolve(import.meta.dirname, "..")
const destination = resolve(root, "vendor/alchemy")
const patch = resolve(root, "patches/alchemy-primitives.patch")
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex")
const git = (...args) => execFileSync("git", args, { cwd: source, encoding: "utf8" }).trim()
const upstreamBase = git("rev-parse", "HEAD")
git("apply", "--reverse", "--check", patch)

const packages = new Map()
for (const file of globSync(
  ["packages/*/package.json", "submodules/distilled/packages/*/package.json"],
  { cwd: source },
)) {
  const manifest = JSON.parse(readFileSync(resolve(source, file), "utf8"))
  packages.set(manifest.name, manifest)
}

const closure = new Set([
  "alchemy",
  "@alchemy.run/cloudflare",
  "@alchemy.run/domain",
  "@alchemy.run/ontology",
  "@alchemy.run/sql",
  "@alchemy.run/stripe",
  "@alchemy.run/better-auth",
  "@alchemy.run/test",
])
// Follow installable dependencies and required peers. Optional peer integrations
// (e.g. AWS and GCP providers) are only installed if requested by a consumer.
for (const name of closure) {
  if (!packages.has(name)) throw new Error(`Missing workspace package ${name} under ${source}`)
  const manifest = packages.get(name)
  for (const kind of ["dependencies", "optionalDependencies", "peerDependencies"]) {
    for (const [dep, range] of Object.entries(manifest[kind] ?? {})) {
      if (kind === "peerDependencies" && manifest.peerDependenciesMeta?.[dep]?.optional) continue
      if (range.startsWith("workspace:")) closure.add(dep)
    }
  }
}

mkdirSync(destination, { recursive: true })
for (const file of globSync("*.tgz", { cwd: destination })) rmSync(resolve(destination, file))
// Use the parent workspace's catalog and pnpm version for Distilled too.
function pack(cwd, filters = []) {
  const output = execFileSync(
    "pnpm",
    [...filters, "pack", "--pack-destination", destination, "--json"],
    {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  )
  return JSON.parse(output)
}
const packed = pack(
  source,
  [...closure].flatMap((name) => ["--filter", name]),
)
// The runtime build writes the current time to dist/.build-stamp. Repack
// without this local cache marker so rebuilds keep the same lockfile integrity.
const runtime = packed.find(({ name }) => name === "@alchemy.run/cloudflare-runtime")
const staging = mkdtempSync(resolve(destination, ".runtime-"))
try {
  execFileSync("tar", ["-xzf", runtime.filename, "-C", staging])
  rmSync(resolve(staging, "package/dist/.build-stamp"), { force: true })
  pack(resolve(staging, "package"))
} finally {
  rmSync(staging, { recursive: true, force: true })
}
// Sigil is the one external @alchemy.run dependency. Repack the locked copy
// already installed in Alchemy so Waystone never fetches it from the registry.
packed.push(pack(resolve(source, "packages/alchemy/node_modules/@alchemy.run/sigil")))
const tarballs = packed
  .map(({ name, filename }) => ({
    name,
    filename: basename(filename),
    sha256: sha256(filename),
  }))
  .sort((a, b) => a.name.localeCompare(b.name, "en"))
for (const name of closure) {
  if (!tarballs.some((entry) => entry.name === name)) throw new Error(`Failed to pack ${name}`)
}
const manifest = { upstreamBase, patchSha256: sha256(patch), tarballs }
writeFileSync(resolve(destination, "MANIFEST.json"), JSON.stringify(manifest, null, 2) + "\n")
