import { randomBytes } from "node:crypto"
import { writeFile } from "node:fs/promises"

const key = () => randomBytes(32).toString("hex")
try {
  await writeFile(".env", `ADMIN_TOKEN=${key()}\nUNIT_SECRET=${key()}\nWAYSTONE_BRIDGES={}\n`, {
    flag: "wx",
    mode: 0o600,
  })
  console.log("Generated .env for a new deployment. Back up both values before deploying.")
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  console.error("An .env file already exists. It was left unchanged.")
  process.exitCode = 1
}
