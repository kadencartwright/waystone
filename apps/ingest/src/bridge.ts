import type { SubtleCrypto as WorkerCrypto } from "@cloudflare/workers-types";
import { Effect } from "effect";
import type { Fact } from "../../../packages/protocol/index.ts";
import { factFields, validateFacts } from "./contract.ts";
import { read } from "./decode.ts";
import {
  DecodeError,
  exact,
  hmacHex,
  invalid,
  validateCaptureRow,
} from "../../../packages/protocol/validation.ts";

const encoder = new TextEncoder();
export function authenticated(request: Request, key: string | undefined) {
  if (
    !key ||
    request.method !== "POST" ||
    new URL(request.url).search ||
    [
      "origin",
      "x-api-key",
      "x-project-key",
      "x-waymark-signature",
      "x-waymark-timestamp",
    ].some((h) => request.headers.has(h))
  )
    return false;
  const token = request.headers.get("authorization");
  if (!token || token.length !== key.length + 7) return false;
  const bytes = encoder.encode(token);
  const expected = encoder.encode("Bearer " + key);
  return (
    bytes.length === expected.length &&
    (crypto.subtle as unknown as WorkerCrypto).timingSafeEqual(bytes, expected)
  );
}

const factKeys = Object.keys(factFields);
const malformed = (cause?: unknown) =>
  cause instanceof DecodeError
    ? cause
    : new DecodeError({ status: 400, message: "Invalid internal payload" });
export function decodeBridge(
  request: Request,
  project: string,
  kind: "batch" | "facts",
  now: number,
) {
  return Effect.gen(function* () {
    if (
      !request.body ||
      request.headers
        .get("content-type")
        ?.split(";")[0]
        .trim()
        .toLowerCase() !== "application/json"
    )
      return yield* malformed();
    const body = yield* read(request.body, { onError: malformed });
    return yield* Effect.try({
      try: () => {
        const data: unknown = JSON.parse(
          new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
            body,
          ),
        );
        if (!exact(data, [kind])) invalid();
        const rows = data[kind];
        if (!Array.isArray(rows) || !rows.length || rows.length > 250)
          invalid();
        if (kind === "batch")
          return { events: rows.map((row) => validateCaptureRow(row, now)) };
        for (const row of rows) {
          if (
            !exact(row, factKeys) ||
            row.project_id !== project ||
            typeof row.fact_id !== "string" ||
            !row.fact_id.trim() ||
            (row.kind !== "release" &&
              row.kind !== "exposure" &&
              row.kind !== "outcome") ||
            ![row.subject, row.unit].every(
              (id) => id === "" || (typeof id === "string" && hmacHex.test(id)),
            )
          )
            invalid();
        }
        const facts = rows as Fact[];
        validateFacts(facts);
        if (facts.some((f) => f.occurred_at_ms < 0 || f.version < 0)) invalid();
        return { facts };
      },
      catch: malformed,
    });
  });
}
