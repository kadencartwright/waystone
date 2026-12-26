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
