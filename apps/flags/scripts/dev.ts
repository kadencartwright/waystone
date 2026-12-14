import { randomBytes } from "node:crypto"
import { Effect, FileSystem, Redacted } from "effect"

// The dev stack never reads deployed secrets or configuration.
export const localKeys = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = ".local/secrets.env"
  yield* fs.makeDirectory(".local", { recursive: true, mode: 0o700 })
  if (!(yield* fs.exists(path))) {
    const key = () => randomBytes(32).toString("hex")
    yield* fs.writeFileString(path, `FLAGSTONE_LOCAL_ADMIN=${key()}\nFLAGSTONE_LOCAL_UNIT=${key()}\n`, {
      flag: "wx",
      mode: 0o600,
    })
  }
  const file = yield* fs.readFileString(path)
  const admin = file.match(/^FLAGSTONE_LOCAL_ADMIN=([a-f0-9]{64})$/m)?.[1]
  const unit = file.match(/^FLAGSTONE_LOCAL_UNIT=([a-f0-9]{64})$/m)?.[1]
  if (!admin || !unit || unit === admin) return yield* Effect.die(new Error("Invalid local secrets file"))
  return { admin: Redacted.make(admin), unit: Redacted.make(unit) }
}).pipe(Effect.orDie)
