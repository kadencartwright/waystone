import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { local, demo, eventually } from "../tests/local.ts";

const arg = (n: number, fallback: number, max: number) => {
  const value = Number(process.argv[n] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > max)
    throw new Error("Invalid benchmark parameter");
  return value;
};
const count = arg(2, 12_000, 100_000);
const batch = arg(3, 4, 50);
const clients = arg(4, 12, 128);
const { send, admin, sink, dispose } = await local([demo]);
try {
  const latency: number[] = [];
  let i = 0;
  const start = performance.now();
  await Promise.all(
    Array.from({ length: clients }, async () => {
      while (i < count) {
        const first = i;
        i += batch;
        const input = Array.from(
          { length: Math.min(batch, count - first) },
          (_, offset) => {
            const n = first + offset;
            const id = "user-" + Math.floor(n / 20);
            const step = n % 20;
            return {
              uuid: crypto.randomUUID(),
              distinct_id: step === 0 ? "device-" + id : id,
              event: step === 1 ? "$identify" : "Audio progress",
              timestamp: new Date().toISOString(),
              properties: {
                $is_identified: step > 0,
                $session_id: id + "-session",
                ...(step === 1
                  ? {
                      $anon_distinct_id: "device-" + id,
                      $set: { plan: "pro" },
                      $set_once: { source: "search" },
                    }
                  : {}),
                progress: n % 100,
                media: { id: "track-" + n, parts: [1, 2, 3] },
                metadata: "a".repeat(3800),
              },
            };
          },
        );
        const before = performance.now();
        const res = await send(input);
        const receipt = (await res.json()) as {
          accepted: number;
          conflicts: number;
        };
        assert.equal(res.status, 200, JSON.stringify(receipt));
        assert.equal(receipt.accepted, input.length);
        assert.equal(receipt.conflicts, 0);
        latency.push(performance.now() - before);
      }
    }),
  );
  const accepted = performance.now();
  await eventually(
    async () =>
      sink.events.length === count && (await admin("status")).batches === 0,
    60_000,
  );
  const delivered = performance.now();
  assert.equal(new Set(sink.events.map((e) => e.uuid)).size, count);
  assert.equal(
    sink.identities.filter((i) => i.kind === "link").length,
    Math.floor((count + 18) / 20),
  );
  latency.sort((a, b) => a - b);
  console.log(
    JSON.stringify(
      {
        runtime: "local workerd, SQLite DO, simulated Basin",
        count,
        batch,
        clients,
        requests: latency.length,
        acceptedPerSecond: Math.round((count * 1000) / (accepted - start)),
        drainedPerSecond: Math.round((count * 1000) / (delivered - start)),
        p95RequestMs: Math.ceil(latency[Math.floor(latency.length * 0.95)]),
        p99RequestMs: Math.ceil(latency[Math.floor(latency.length * 0.99)]),
        uniqueEvents: count,
        identityRows: sink.identities.length,
        storageBytes: (await admin("status")).storage_bytes,
      },
      null,
      2,
    ),
  );
} finally {
  await dispose();
}
