import { build } from "esbuild"
import { mkdir, writeFile, copyFile, readFile, readdir, rm } from "node:fs/promises"
import { gzipSync } from "node:zlib"
import { bundle } from "./local.ts"

const module = await bundle()
await mkdir("build", { recursive: true })
await writeFile("build/worker.mjs", module)
console.log("Worker bundle", gzipSync(module).length, "bytes gzipped")

const { version, dependencies } = JSON.parse(await readFile("package.json", "utf8"))
async function library(folder, name, entries, peers) {
  const dir = "build/" + folder
  const exports = Object.fromEntries(
    Object.entries(entries).map(([key, entry]) => [
      key,
      { types: "./" + entry + ".d.ts", import: "./" + entry + ".js" },
    ]),
  )
  const result = await build({
    metafile: true,
    entryPoints: Object.values(entries).map((entry) => "src/" + entry + ".ts"),
    bundle: true,
    format: "esm",
    target: "es2023",
    splitting: true,
    outdir: dir,
    chunkNames: "shared/[hash]",
    external: Object.keys(peers),
    legalComments: "eof",
  })
  // Include notices for transitive validation libraries embedded in the server SDK.
  const dependencies = new Set()
  for (const input of Object.keys(result.metafile.inputs)) {
    const root = input.match(/^(.*\bnode_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1]
    if (root) dependencies.add(root)
  }
  const notices = []
  for (const root of [...dependencies].sort()) {
    const file = (await readdir(root)).find((name) => /^license(?:-mit)?(?:\.(?:txt|md))?$/i.test(name))
    if (!file) throw new Error("Missing SDK dependency license for " + root)
    const { name, version } = JSON.parse(await readFile(root + "/package.json", "utf8"))
    notices.push(name + " " + version + "\n" + (await readFile(root + "/" + file, "utf8")))
  }
  if (notices.length) await writeFile(dir + "/THIRD-PARTY-NOTICES.txt", notices.join("\n\n"))
  await writeFile(
    dir + "/package.json",
    JSON.stringify(
      {
        name: "@waystone/" + name,
        version,
        type: "module",
        exports,
        peerDependencies: peers,
        peerDependenciesMeta: Object.fromEntries(Object.keys(peers).map((pkg) => [pkg, { optional: true }])),
      },
      null,
      2,
    ),
  )
}
await rm("build/sdk/shared", { force: true, recursive: true })
await rm("build/browser/shared", { force: true, recursive: true })
await library(
  "sdk",
  "server",
  { ".": "sdk", "./effect": "effect", "./openfeature": "openfeature" },
  { effect: "^4.2.1", "@openfeature/server-sdk": "^" + dependencies["@openfeature/server-sdk"] },
)
await library(
  "browser",
  "browser",
  { ".": "browser", "./openfeature": "browser-openfeature" },
  { "@openfeature/web-sdk": "^" + dependencies["@openfeature/web-sdk"] },
)
await mkdir("build/browser/core", { recursive: true })
for (const part of [
  "browser",
  "browser-openfeature",
  "collection",
  "core/capture",
  "core/types",
  "core/measurement",
  "core/metrics",
]) {
  const file = part + ".d.ts"
  await copyFile("build/sdk/" + file, "build/browser/" + file)
  if (part.startsWith("browser")) await rm("build/sdk/" + file)
}
