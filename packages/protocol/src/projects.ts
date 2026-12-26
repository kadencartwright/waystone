// One spelling of a project ID everywhere: routes, object names and SQL.
import { environment } from "@waystone/protocol/bridges";
export interface Project {
  id: string;
  key: string;
  adminKey?: string;
  bridgeKey?: string;
  erasureKey?: string;
  origins?: string[];
  requireSignedIdentity?: boolean;
}

export function parseProjects(raw: string): Project[] {
  const invalid = () => new Error("Invalid PROJECTS configuration");
  let items;
  try {
    items = JSON.parse(raw);
  } catch {
    throw invalid();
  }
  if (!Array.isArray(items) || !items.length) throw invalid();
  const names = new Set<string>();
  const secrets = new Set<string>();
  for (const p of items) {
    if (
      !p ||
      typeof p.id !== "string" ||
      !environment.test(p.id) ||
      names.has(p.id) ||
      typeof p.key !== "string" ||
      p.key.length < 12 ||
      p.key.length > 512 ||
      !/^[!-~]+$/.test(p.key) ||
      [p.adminKey, p.bridgeKey, p.erasureKey].some(
        (key) =>
          key !== undefined &&
          (typeof key !== "string" ||
            key.length < 32 ||
            key.length > 512 ||
            !/^[!-~]+$/.test(key)),
      ) ||
      (p.requireSignedIdentity !== undefined &&
        typeof p.requireSignedIdentity !== "boolean") ||
      (p.requireSignedIdentity && !p.adminKey) ||
      (p.origins !== undefined &&
        (!Array.isArray(p.origins) || !p.origins.every(validOrigin))) ||
      Object.keys(p).some(
        (k) =>
          ![
            "id",
            "key",
            "origins",
            "adminKey",
            "bridgeKey",
            "erasureKey",
            "requireSignedIdentity",
          ].includes(k),
      )
    )
      throw invalid();
    names.add(p.id);
    for (const key of [p.key, p.adminKey, p.bridgeKey, p.erasureKey]) {
      if (key === undefined) continue;
      if (secrets.has(key)) throw invalid();
      secrets.add(key);
    }
  }
  return items;
}

function validOrigin(origin: unknown) {
  if (typeof origin !== "string") return false;
  try {
    const url = new URL(origin);
    return /^https?:$/.test(url.protocol) && url.origin === origin;
  } catch {
    return false;
  }
}
