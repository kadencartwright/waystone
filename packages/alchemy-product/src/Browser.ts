/** Only same-origin paths. Previously queued events never follow a new login or consent epoch. */
export function browser(send: (path: string, init?: RequestInit) => Promise<Response> = fetch) {
  let current = "",
    generation = 0;
  const queue: { name: string; uuid: string; at: number; properties: object }[] = [];
  let pending: AbortController | undefined;
  function reset() {
    generation++;
    current = "";
    queue.length = 0;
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
    async capture(name: string, properties: object) {
      if (!current || queue.length >= 256) return;
      queue.push({
        name,
        properties: structuredClone(properties),
        uuid: crypto.randomUUID(),
        at: Date.now(),
      });
      await flush();
    },
    get size() {
      return queue.length;
    },
  };
}
