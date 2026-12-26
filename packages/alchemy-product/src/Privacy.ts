export type Permission = "grant" | "withdraw" | "erase";
export type Consent = { revision: number; permission: Permission };
/** A new grant must acknowledge the exact server revision. Erasure is terminal. */
export function receipt(
  current: Consent | undefined,
  expected: number,
  permission: Permission,
): Consent {
  if (
    !["grant", "withdraw", "erase"].includes(permission) ||
    current?.permission === "erase" ||
    (current?.revision ?? 0) !== expected
  )
    throw new Error("Stale or terminal receipt");
  return { permission, revision: expected + 1 };
}

export const validId = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= 400 &&
  v.trim() === v &&
  !/[\u0000-\u001f\u007f]|[\ud800-\udfff]/u.test(v);

/** The collector must return the canonical ID first, followed by at most 512 linked IDs. */
export function validErasureGroup(ids: unknown, id: string): ids is string[] {
  return Array.isArray(ids) && ids[0] === id && ids.length <= 513 && ids.every(validId);
}

export * from "./Domain/Erasure.ts";
export const purposes = ["measurement", "personalization", "outreach", "analytics"] as const;
export type Purpose = (typeof purposes)[number];
export type Receipts = Partial<Record<Purpose, Consent>>;
export function permitted(receipts: Receipts, purpose: Purpose) {
  return purposes.includes(purpose) && receipts[purpose]?.permission === "grant";
}
export function recordConsent(
  receipts: Receipts,
  purpose: Purpose,
  expected: number,
  permission: Permission,
): Receipts {
  if (!purposes.includes(purpose)) throw Error("Unknown purpose");
  const next = receipt(receipts[purpose], expected, permission);
  if (permission !== "erase") return { ...receipts, [purpose]: next };
  return Object.fromEntries(
    purposes.map((key) => [key, { permission, revision: (receipts[key]?.revision ?? 0) + 1 }]),
  );
}
