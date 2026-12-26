export type QueryScope = {
  tenant: string
  authScope: string
  revision: string | number
  dataCutoff: number
  privacyRevision: number
}
type Entry = { tenant: string; expires: number; value?: unknown; pending?: Promise<unknown> }

/** Per-isolate LRU. Every pending writer owns its slot until replaced or invalidated. */
export class QueryCache {
  private entries = new Map<string, Entry>()
  reads = 0
  constructor(readonly capacity = 128) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw Error("Invalid capacity")
  }
  invalidate(tenant: string) {
    for (const [key, entry] of this.entries) if (entry.tenant === tenant) this.entries.delete(key)
  }
  async query<T>(
    scope: QueryScope,
    query: string,
    maxAgeMs: number,
    load: () => Promise<T>,
    force = false,
    now = Date.now,
    expiresAt?: (value: T) => number,
  ): Promise<T> {
    const { tenant, authScope, revision, dataCutoff, privacyRevision } = scope
    if (
      !tenant ||
      !authScope ||
      !Number.isSafeInteger(dataCutoff) ||
      !Number.isSafeInteger(privacyRevision) ||
      !(typeof revision === "string" ? revision.length : Number.isSafeInteger(revision)) ||
      !Number.isSafeInteger(maxAgeMs) ||
      maxAgeMs < 0
    )
      throw Error("Invalid cache scope or freshness")
    const key = JSON.stringify([tenant, authScope, revision, dataCutoff, privacyRevision, query])
    if (!force) {
      this.reads++
      const hit = this.entries.get(key)
      if (hit?.pending) {
        const value = await hit.pending
        if (this.entries.get(key) !== hit) throw Error("Refresh invalidated")
        return structuredClone(value) as T
      }
      if (hit && hit.expires > now() && "value" in hit) {
        this.entries.delete(key)
        this.entries.set(key, hit)
        return structuredClone(hit.value) as T
      }
    }
    const slot: Entry = { tenant, expires: 0 }
    this.entries.delete(key)
    this.entries.set(key, slot)
    if (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!)
    try {
      slot.pending = load()
      const value = (await slot.pending) as T
      delete slot.pending
      if (this.entries.get(key) !== slot) throw Error("Refresh invalidated")
      slot.value = structuredClone(value)
      slot.expires = Math.min(now() + maxAgeMs, expiresAt?.(value) ?? Infinity)
      return value
    } catch (error) {
      if (this.entries.get(key) === slot) this.entries.delete(key)
      throw error
    }
  }
}
