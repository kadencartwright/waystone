import { mkdir, writeFile } from "node:fs/promises"
import { gzipSync } from "node:zlib"
import { bundle } from "./local.ts"

const worker = await bundle()
await mkdir("build", { recursive: true })
await writeFile("build/worker.mjs", worker)
console.log("Worker bundle", gzipSync(worker).length, "bytes gzipped")
