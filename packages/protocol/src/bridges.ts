export type Bridge = { origin: string; key: string; erasureKey?: string }
export const environment = /^[a-z][a-z0-9-]{0,47}$/

// Validated both before deployment and by the Worker. Never include supplied
// values in errors, including URLs which could contain secrets.
export function parseBridges(raw: string, reserved: string[]) {
  const registry = new Map<string, Bridge>()
  const keys = new Set(reserved)
  try {
    const config = JSON.parse(raw) as Record<string, Bridge>
    if (!config || typeof config !== "object" || Array.isArray(config)) throw Error()
    for (const [name, target] of Object.entries(config)) {
      const { origin, key, erasureKey } = target
      const url = new URL(origin)
      if (
        !environment.test(name) ||
        Object.keys(target).length !== (erasureKey === undefined ? 2 : 3) ||
        url.origin !== origin ||
        url.protocol !== "https:" ||
        typeof key !== "string" ||
        !/^[!-~]{32,512}$/.test(key) ||
        keys.has(key) ||
        (erasureKey !== undefined &&
          (typeof erasureKey !== "string" ||
            !/^[!-~]{32,512}$/.test(erasureKey) ||
            erasureKey === key ||
            keys.has(erasureKey)))
      )
        throw Error()
      keys.add(key)
      if (erasureKey) keys.add(erasureKey)
      registry.set(name, { origin, key, erasureKey })
    }
    return registry
  } catch {
    throw Error("Invalid bridge configuration")
  }
}
