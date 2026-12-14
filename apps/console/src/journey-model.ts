import type { Row } from "@waystone/core/studio"

// A branch belongs to one observed prefix. Two "Play" nodes reached through
// different actions must stay separate, even if their next action is the same.
export type Branch = {
  path: string[]
  count: number
  children: Map<string, Branch>
  ended?: { label: string; count: number; people?: number }
}
const branch = (path: string[]): Branch => ({ path, count: 0, children: new Map() })
export function journeyTrees(rows: Row[], grouped: boolean) {
  const roots = new Map<string, Branch>()
  for (const { label, value, people, series } of rows) {
    if (typeof label !== "string" || typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
      return
    if (
      people != null &&
      (typeof people !== "number" || !Number.isSafeInteger(people) || people < 1 || people > value)
    )
      return
    let steps: unknown
    try {
      steps = JSON.parse(label)
    } catch {
      return
    }
    if (
      !Array.isArray(steps) ||
      !steps.length ||
      steps.length > 5 ||
      steps.some((step) => typeof step !== "string" || !step.trim())
    )
      return
    const key = grouped ? String(series) : ""
    let node = roots.get(key) ?? branch([])
    roots.set(key, node)
    node.count += value
    if (!Number.isSafeInteger(node.count)) return
    for (const step of steps) {
      const child: Branch = node.children.get(step) ?? branch([...node.path, step])
      node.children.set(step, child)
      child.count += value
      node = child
    }
    if (node.ended) return
    node.ended = { label, count: value, ...(typeof people === "number" ? { people } : {}) }
  }
  return roots
}

export const rankedChildren = (node: Branch) => [...node.children.values()].sort((a, b) => b.count - a.count)

export function layers(root: Branch) {
  type Block = { node: Branch; left: number; share: number; stop: boolean }
  const levels: Block[][] = []
  function visit(node: Branch, start: number) {
    const row = node.path.length - root.path.length
    if (!node.children.size && (!row || node.path.length === 5)) return
    const items = (levels[row] ??= [])
    let offset = start
    for (const next of rankedChildren(node)) {
      items.push({ node: next, left: offset / root.count, share: next.count / root.count, stop: false })
      visit(next, offset)
      offset += next.count
    }
    if (node.ended)
      items.push({ node, left: offset / root.count, share: node.ended.count / root.count, stop: true })
  }
  visit(root, 0)
  return levels
}
