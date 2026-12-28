export type FlagDecision = { variant: string; value: unknown; rule?: string };

/** Only same-origin paths. Previously queued events never follow a new login or consent epoch. */
export function browser(
  send: (path: string, init?: RequestInit) => Promise<Response> = fetch,
  now: () => number = Date.now,
) {
  let current = "",
    generation = 0,
    flagRead = 0;
  let decisions: Record<string, FlagDecision> = {};
  const listeners = new Set<(next: Record<string, FlagDecision>) => void>();
  const queue: { name: string; uuid: string; at: number; properties: object }[] = [];
  let pending: AbortController | undefined;
  function updateFlags(next: Record<string, FlagDecision>) {
    decisions = next;
    for (const fn of listeners) fn(decisions);
  }
  function reset() {
    generation++;
    current = "";
    queue.length = 0;
    decisions = {};
    pending?.abort();
    pending = undefined;
  }
  async function flush() {
    if (pending || !current) return;
    const epoch = generation,
      control = (pending = new AbortController());
    try {
      while (queue.length && epoch === generation) {
        const response = await send("/_product/e", {
          method: "POST",
          headers: { "content-type": "application/json", "x-product-session": current },
          body: JSON.stringify(queue[0]),
          signal: control.signal,
        });
        if (epoch !== generation) return;
        if (response.status === 403 || response.status === 401) {
          reset();
          return;
        }
        if (!response.ok) return;
        const body = (await response.json().catch(() => null)) as {
          flags?: { decisions?: Record<string, FlagDecision> };
        } | null;
        if (epoch !== generation) return;
        if (body?.flags?.decisions) {
          // A GET started before this capture may still return the old audience.
          flagRead++;
          updateFlags(body.flags.decisions);
        }
        queue.shift();
      }
    } catch {
      /* Offline. Reuse the exact UUID on the next flush. */
    } finally {
      if (generation === epoch) pending = undefined;
    }
  }
  return {
    reset,
    logout: reset,
    withdraw: reset,
    flush,
    session(key: string) {
      if (key !== current) {
        reset();
        current = key;
      }
    },
    async connect() {
      const epoch = generation;
      const r = await send("/_product/session", { cache: "no-store" });
      const key = r.ok ? ((await r.json()) as { session: string }).session : "";
      if (epoch === generation) this.session(key);
    },
    async flags() {
      const epoch = generation;
      const read = ++flagRead;
      const r = await send("/_product/flags", { cache: "no-store" });
      if (!r.ok || epoch !== generation) return decisions;
      const body = (await r.json().catch(() => null)) as {
        decisions?: Record<string, FlagDecision>;
      } | null;
      if (epoch === generation && read === flagRead && body?.decisions) updateFlags(body.decisions);
      return decisions;
    },
    flag<T>(key: string, fallback: T): T {
      return Object.hasOwn(decisions, key) ? (decisions[key].value as T) : fallback;
    },
    onFlags(fn: (next: Record<string, FlagDecision>) => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    async capture(name: string, properties: object) {
      if (!current || queue.length >= 256) return;
      queue.push({
        name,
        properties: structuredClone(properties),
        uuid: crypto.randomUUID(),
        at: now(),
      });
      await flush();
    },
    get size() {
      return queue.length;
    },
  };
}
