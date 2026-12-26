import { build } from "esbuild"
import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { basename, dirname, join, relative, resolve, sep } from "node:path"
import ts from "typescript"

// The workspace links source files. Each published package must stand alone,
// including its declaration graph, with only the adapter peers left external.
const {
  name,
  version,
  type,
  exports: sources,
  peerDependencies,
  peerDependenciesMeta,
} = JSON.parse(await readFile("package.json", "utf8"))
if (!["@waystone/server", "@waystone/browser"].includes(name)) {
  throw new Error("Run build-sdk from a Waystone SDK workspace.")
}
const exports = Object.fromEntries(
  Object.entries(sources).map(([key, file]) => {
    const entry = "./" + basename(file, ".ts")
    return [key, { types: entry + ".d.ts", import: entry + ".js" }]
  }),
)
const peers = Object.keys(peerDependencies)
const product = resolve("../alchemy-product/src")
const core = resolve("../core/src")
const src = resolve("src")

function declarations() {
  // Include core as local source so TypeScript emits the referenced declarations
  // instead of treating the pnpm workspace symlink as an installed dependency.
  const config = ts.getParsedCommandLineOfConfigFile(
    resolve("tsconfig.json"),
    {
      paths: {
        "@waystone/core/*": [join(core, "*")],
        "@waystone/alchemy-product/*": [join(product, "*")],
      },
      rootDir: resolve(".."),
      outDir: resolve("dist"),
      noEmit: false,
      declaration: true,
      emitDeclarationOnly: true,
    },
    { ...ts.sys, onUnRecoverableConfigFileDiagnostic: fail },
  )
  const program = ts.createProgram(config.fileNames, config.options)
  const files = new Map()
  const emitted = program.emit(undefined, (_, text, _bom, _error, [source]) => {
    files.set(declarationPath(source.fileName), { text, source: source.fileName })
  })
  const errors = [...config.errors, ...ts.getPreEmitDiagnostics(program), ...emitted.diagnostics]
  if (errors.length) fail(...errors)

  // Walk only public signatures. Inferred import() types can point into core
  // even when there is no corresponding import in the original source.
  const result = new Map()
  function include(file) {
    if (result.has(file)) return
    if (!files.has(file)) throw new Error("Missing SDK declaration " + file)
    let { text, source } = files.get(file)
    result.set(file, text)
    for (const { fileName, pos, end } of ts.preProcessFile(text).importedFiles.reverse()) {
      if (peers.some((peer) => fileName === peer || fileName.startsWith(peer + "/"))) continue
      const target = fileName.startsWith("@waystone/alchemy-product/")
        ? join(product, fileName.slice("@waystone/alchemy-product/".length))
        : fileName.startsWith("@waystone/core/")
          ? join(core, fileName.slice("@waystone/core/".length))
          : resolve(dirname(source), fileName)
      const dep = declarationPath(target)
      include(dep)
      const path = relative(dirname(file), dep)
        .split(sep)
        .join("/")
        .replace(/\.d\.ts$/, ".js")
      // preProcessFile reports the opening quote and the final character.
      text = text.slice(0, pos + 1) + (path.startsWith(".") ? path : "./" + path) + text.slice(end + 1)
    }
    result.set(file, text)
  }
  for (const file of Object.values(sources)) include(declarationPath(resolve(file)))
  return result
}

function declarationPath(file) {
  if (file.startsWith(product + sep))
    return join("product", relative(product, file)).replace(/\.[jt]s$/, "") + ".d.ts"
  if (file.startsWith(core + sep)) return join("core", relative(core, file)).replace(/\.[jt]s$/, "") + ".d.ts"
  if (file.startsWith(src + sep)) return relative(src, file).replace(/\.[jt]s$/, "") + ".d.ts"
  throw new Error("Unexpected SDK declaration source " + file)
}

function fail(...errors) {
  throw new Error(
    ts.formatDiagnostics(errors, {
      getCanonicalFileName: (file) => file,
      getCurrentDirectory: process.cwd,
      getNewLine: () => "\n",
    }),
  )
}

async function notices(inputs) {
  // Match the innermost package, including scoped names under pnpm's virtual store.
  const roots = new Set()
  for (const input of Object.keys(inputs)) {
    const root = input.match(/^(.*\bnode_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1]
    if (root) roots.add(root)
  }
  const notices = new Set()
  for (const root of roots) {
    const file = (await readdir(root)).find((name) => /^licen[cs]e(?:-mit)?(?:\.(?:txt|md))?$/i.test(name))
    if (!file) throw new Error("Missing SDK dependency license for " + root)
    const { name, version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"))
    notices.add(name + " " + version + "\n" + (await readFile(join(root, file), "utf8")))
  }
  if (notices.size) await writeFile("dist/THIRD-PARTY-NOTICES.txt", [...notices].sort().join("\n\n"))
}

const types = declarations()
await rm("dist", { force: true, recursive: true })
const { metafile } = await build({
  metafile: true,
  entryPoints: Object.values(sources),
  bundle: true,
  format: "esm",
  target: "es2023",
  splitting: true,
  outdir: "dist",
  chunkNames: "shared/[hash]",
  external: peers,
  legalComments: "eof",
})
if (name === "@waystone/browser") {
  for (const path of Object.keys(metafile.inputs)) {
    if (/(@alchemy\.run\/cloudflare|node:|bun:|sql-parser)/.test(path))
      throw new Error("Server dependency in browser SDK: " + path)
  }
}
for (const [file, text] of types) {
  await mkdir(join("dist", dirname(file)), { recursive: true })
  await writeFile(join("dist", file), text)
}
await notices(metafile.inputs)
await writeFile(
  "dist/package.json",
  JSON.stringify({ name, version, type, exports, peerDependencies, peerDependenciesMeta }, null, 2) + "\n",
)
