// Compare arbitrarily large numeric identifiers without losing precision.
const numeric = /^(0|[1-9][0-9]*)$/
function compareNumber(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length
  return a === b ? 0 : a < b ? -1 : 1
}

function semver(text: string) {
  if (text.length > 256) return
  const match =
    /^(\d+)\.(\d+)\.(\d+)(?:-([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*))?(?:\+[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*)?$/.exec(
      text,
    )
  if (!match) return
  const core = match.slice(1, 4)
  const pre = match[4]?.split(".") ?? []
  if (!core.every((x) => numeric.test(x)) || pre.some((x) => /^0\d+$/.test(x))) return
  return { core, pre }
}

/** SemVer 2 precedence, ignoring build metadata. Invalid versions never match. */
export function compareVersions(left: string, right: string): number | undefined {
  const a = semver(left)
  const b = semver(right)
  if (!a || !b) return
  for (let i = 0; i < 3; i++) {
    const diff = compareNumber(a.core[i]!, b.core[i]!)
    if (diff) return diff
  }
  if (!a.pre.length || !b.pre.length) return Number(!a.pre.length) - Number(!b.pre.length)
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i]!
    const y = b.pre[i]!
    if (x === y) continue
    if (numeric.test(x)) return numeric.test(y) ? compareNumber(x, y) : -1
    if (numeric.test(y)) return 1
    return x < y ? -1 : 1
  }
  return a.pre.length - b.pre.length
}

function v4(address: string) {
  const parts = address.split(".")
  if (parts.length !== 4 || parts.some((p) => !numeric.test(p) || Number(p) > 255)) return
  return parts.map(Number)
}

function ipBytes(address: string): number[] | undefined {
  if (address.length > 45) return
  if (!address.includes(":")) return v4(address)

  // IPv6 can end in two hextets encoded as a dotted-quad IPv4 address.
  if (address.includes(".")) {
    const stop = address.lastIndexOf(":") + 1
    const tail = v4(address.slice(stop))
    if (!tail) return
    address =
      address.slice(0, stop) +
      (256 * tail[0]! + tail[1]!).toString(16) +
      ":" +
      (256 * tail[2]! + tail[3]!).toString(16)
  }
  const halves = address.split("::")
  if (halves.length > 2) return
  const left = halves[0] ? halves[0].split(":") : []
  const right = halves[1] ? halves[1].split(":") : []
  const gap = 8 - left.length - right.length
  if (halves.length === 2 ? gap < 1 : gap !== 0) return
  const groups = [...left, ...Array<string>(gap).fill("0"), ...right]
  if (groups.some((g) => !/^[0-9a-fA-F]{1,4}$/.test(g))) return
  return groups.flatMap((g) => {
    const pair = parseInt(g, 16)
    return [pair >>> 8, pair & 255]
  })
}

export function parseCidr(cidr: string) {
  const parts = cidr.split("/")
  if (parts.length !== 2 || !numeric.test(parts[1]!)) return
  const bytes = ipBytes(parts[0]!)
  const prefix = Number(parts[1])
  if (!bytes || prefix > bytes.length * 8) return
  return { bytes, prefix }
}

export function inCidr(address: string, cidr: string): boolean {
  const ip = ipBytes(address)
  const network = parseCidr(cidr)
  if (!network || !ip || ip.length !== network.bytes.length) return false
  for (let i = 0; i * 8 < network.prefix; i++) {
    const shift = Math.max(0, (i + 1) * 8 - network.prefix)
    if (ip[i]! >>> shift !== network.bytes[i]! >>> shift) return false
  }
  return true
}
