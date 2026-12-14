import { strict as assert } from "node:assert"
import { spawn } from "node:child_process"
import { join } from "node:path"
import { sampleConfig } from "@waystone/core/sample"
import { local } from "./local.ts"

function dotnet(args: string[], settings: Record<string, string> = {}) {
  const root = process.env.DOTNET_ROOT
  const executable = root ? join(root, process.platform === "win32" ? "dotnet.exe" : "dotnet") : "dotnet"
  return new Promise<void>((resolve, reject) => {
    const child = spawn(executable, args, {
      stdio: "inherit",
      env: {
        ...process.env,
        ...settings,
        DOTNET_CLI_TELEMETRY_OPTOUT: "1",
        DOTNET_NOLOGO: "1",
        DOTNET_GENERATE_ASPNET_CERTIFICATE: "false",
      },
    })
    child.on("error", reject)
    child.on("exit", (code) => {
      if (code === 0) resolve()
      else reject(new Error("dotnet " + args[0] + " failed with exit " + code))
    })
  })
}

await dotnet([
  "pack",
  "../../packages/dotnet/Flagstone.Server",
  "-c",
  "Release",
  "-o",
  "../../packages/dotnet/dist",
])
const admin = "dotnet-test-admin".repeat(4)
const runtime = await local({ admin, secret: "dotnet-test-secret".repeat(4) })
try {
  const { origin } = await runtime.ready
  const base = origin + "/v1/dotnet/"
  const headers = { Authorization: "Bearer " + admin, "Content-Type": "application/json" }
  const config = structuredClone(sampleConfig)
  config.flags.find((f) => f.key === "checkout-offer")!.browser = true
  config.flags.find((f) => f.key === "search-layout")!.experiment!.guardrails = [
    { key: "revenue", direction: "increase", threshold: 1, aggregation: "sum", currency: "USD", max: 1000 },
  ]
  const publish = await fetch(base + "config", {
    method: "PUT",
    headers,
    body: JSON.stringify({ version: 0, config, message: ".NET SDK integration" }),
  })
  assert.equal(publish.status, 200, await publish.text())
  const { key } = (await (await fetch(base + "key", { headers })).json()) as { key: string }
  await dotnet(["run", "--project", "../../packages/dotnet/Flagstone.Integration", "-c", "Release"], {
    FLAGSTONE_TEST_ORIGIN: origin,
    FLAGSTONE_TEST_KEY: key,
  })
} finally {
  await runtime.dispose()
}
