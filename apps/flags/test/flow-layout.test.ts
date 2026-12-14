import { expect, it } from "vitest"
import { flowLayout, flowSegments } from "../src/console/flow-layout.ts"

const columns = ["source", "target", "value"]
const rows = [
  { source: "Read", target: "Play", value: 4 },
  { source: "Read", target: "Share", value: 8 },
  { source: "Share", target: "Share", value: 2 },
  { source: "Play", target: "Read", value: 1 },
]

it("measures the same transition once at both ends, preserves self-links and fills every node", () => {
  const [data] = flowSegments(rows, columns)!
  expect(data.total).toBe(15)
  const { ribbons, sources, targets, height } = flowLayout(data)!
  expect(ribbons).toHaveLength(4)
  expect(sources.map((s) => [s.name, s.count])).toEqual([
    ["Read", 12],
    ["Share", 2],
    ["Play", 1],
  ])
  expect(targets.find((node) => node.name === "Share")?.count).toBe(10)
  for (const side of [sources, targets]) {
    for (const node of side) {
      expect(node.cursor).toBeCloseTo(node.y + node.size)
      expect(node.cursor).toBeLessThanOrEqual(height)
      expect(node.y).toBeGreaterThanOrEqual(0)
    }
  }
  const thickness = (count: number) => ribbons.find((r) => r.link.value === count)!.thickness
  expect(thickness(4)).toBeCloseTo(thickness(1) * 4)
  for (const ribbon of ribbons) expect(ribbon.d).not.toMatch(/NaN|Infinity/)
})

it("keeps segment drill labels, people and transition counts distinct and starts with the largest segment", () => {
  const segmented = [1, 6].map((value) => ({
    ...rows[0],
    value,
    series: String(value),
    label: "custom",
    people: 1,
  }))
  const groups = flowSegments(segmented, [...columns, "series", "label", "people"])!
  expect(groups.map((g) => g.total)).toEqual([6, 1])
  expect(groups[0]).toMatchObject({ series: "6", links: [{ label: "custom", people: 1, value: 6 }] })
})

it("accepts unambiguous cached pairs, rejecting ambiguous or invalid counts and repeated pairs", () => {
  const cache = ["label", "value"]
  expect(flowSegments([{ label: "Read → Play", value: 1 }], cache)?.[0].links[0]).toMatchObject({
    source: "Read",
    target: "Play",
  })
  expect(flowSegments([{ label: "Read → Play → Share", value: 1 }], cache)).toBeUndefined()
  expect(flowSegments([...rows, rows[0]], columns)).toBeUndefined()
  for (const value of [0, -1, NaN, Infinity, null, 1.1]) {
    expect(flowSegments([{ ...rows[0], value }], columns)).toBeUndefined()
  }
  expect(flowSegments([{ ...rows[0], people: 10 }], columns)).toBeUndefined()
})

it("keeps label space independent of volume, without rounding away small links", () => {
  const uneven = Array.from({ length: 6 }, (_, i) => ({
    source: "X",
    target: String(i),
    value: i ? 1 : 100000,
  }))
  const layout = flowLayout(flowSegments(uneven, columns)![0])!
  expect(layout.ribbons).toHaveLength(6)
  for (const { link, thickness } of layout.ribbons) expect(thickness).toBeCloseTo((128 * link.value) / 100005)
  const centers = layout.targets.map((n) => n.y + n.size / 2)
  for (let i = 1; i < centers.length; i++) expect(centers[i] - centers[i - 1]).toBeGreaterThan(47)
})
