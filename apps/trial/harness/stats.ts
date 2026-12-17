export function summary(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b)
  // Nearest rank. With few samples the high percentiles are simply the maximum.
  const at = (p: number) => round(sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? NaN)
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) }
}
export type Summary = ReturnType<typeof summary>
export const round = (value: number) => Math.round(value * 100) / 100

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)))

// Starts each call on schedule whether or not earlier ones have finished, and
// times it from when it was due. Waiting for answers before sending more would
// hide exactly the queueing a load test is looking for.
export async function openLoop(
  { rate, seconds, inFlight = 2_000 }: { rate: number; seconds: number; inFlight?: number },
  call: (n: number) => Promise<void>,
) {
  const total = Math.round(rate * seconds)
  const ms: number[] = []
  const running = new Set<Promise<void>>()
  const start = performance.now()
  let late = 0
  let stopped: { error: unknown } | undefined
  for (let n = 0; n < total && !stopped; n++) {
    const due = start + (n * 1_000) / rate
    const wait = due - performance.now()
    if (wait > 1) await sleep(wait)
    // Past this the machine running the test is the bottleneck.
    if (running.size >= inFlight) {
      late++
      await Promise.race(running)
    }
    const work: Promise<void> = call(n)
      .catch((error) => void (stopped ??= { error }))
      .finally(() => {
        ms.push(performance.now() - due)
        running.delete(work)
      })
    running.add(work)
  }
  await Promise.all(running)
  if (stopped) throw stopped.error
  return { total, late, seconds: round((performance.now() - start) / 1_000), ms }
}

export async function pooled<T, R>(items: T[], width: number, call: (item: T, n: number) => Promise<R>) {
  const results: R[] = new Array(items.length)
  let next = 0
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length) {
        const n = next++
        results[n] = await call(items[n], n)
      }
    }),
  )
  return results
}
