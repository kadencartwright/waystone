import { randomBytes } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"

// Persist random development-only secrets across restarts, separate from deployment.
await mkdir(".local", { recursive: true, mode: 0o700 })
const path = ".local/secrets.env"
try {
  const key = () => randomBytes(32).toString("hex")
  await writeFile(path, `FLAGSTONE_LOCAL_ADMIN=${key()}\nFLAGSTONE_LOCAL_UNIT=${key()}\n`, {
    flag: "wx",
    mode: 0o600,
  })
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
}
const token = (await readFile(path, "utf8")).match(/^FLAGSTONE_LOCAL_ADMIN=(.+)$/m)?.[1]
console.log("Local admin token", token)
