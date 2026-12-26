import type { Config, Flag } from "./types.ts"

export type DevelopmentOverrides = {
  /** Trusted application subject. A group ID never selects an override. */
  subject: string
  /** Map flag keys to variant keys from the current development snapshot. */
  variants: Readonly<Record<string, string>>
}

export function developmentScope(environment: string, input: DevelopmentOverrides) {
  if (!["dev", "development", "local"].includes(environment))
    throw new Error("Personal overrides require the dev, development or local environment")
  if (typeof input?.subject !== "string" || !input.subject.trim() || input.subject.length > 256)
    throw new Error("Provide a single development subject")
  const { subject, variants } = input
  if (!variants || typeof variants !== "object" || Array.isArray(variants))
    throw new Error("Expected a development override map")
  const selections = new Map(Object.entries(variants))
  if (!selections.size || selections.size > 1000) throw new Error("Provide 1–1000 development overrides")

  return {
    subject,
    overrides: (key: string) => selections.has(key),
    browserGrant(id: string, origin: string, allowEvents = false): DevelopmentOverrides {
      const app = new URL(origin)
      if (
        id !== subject ||
        allowEvents !== false ||
        app.origin !== origin ||
        !["http:", "https:"].includes(app.protocol) ||
        !["localhost", "127.0.0.1", "[::1]"].includes(app.hostname)
      )
        throw new Error("Development sessions require a read-only grant for the exact subject on loopback")
      return { subject, variants: Object.fromEntries(selections) }
    },
    // Change only the local evaluation graph. Prerequisites, segments and all variables in
    // the selected variant see the same decision even when the flag was not requested directly.
    preview(config: Config, browserKeys?: string[]): Config {
      const byKey = new Map(config.flags.map((flag) => [flag.key, flag]))
      for (const [key, variant] of selections) {
        const flag = byKey.get(key)
        if (browserKeys && (!flag?.browser || !browserKeys.includes(key)))
          throw new Error("Development overrides must be browser-visible and included in the session")
        if (!flag?.variants.some((v) => v.key === variant))
          throw new Error("Unknown flag or variant in development override for " + key)
      }
      const flags = config.flags.map((flag): Flag => {
        const variant = selections.get(flag.key)
        if (!variant) return flag
        return {
          ...flag,
          enabled: true,
          group: undefined,
          experiment: undefined,
          eligibility: undefined,
          rules: [{ name: "Personal override", when: { all: [] }, variant }],
        }
      })
      return { ...config, flags }
    },
  }
}
