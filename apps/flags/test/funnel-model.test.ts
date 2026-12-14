import { expect, it } from "vitest"
import { funnelSeries } from "../src/console/funnel-model"

const columns = ["label", "value"]
const funnel = (...values: (number | null)[]) =>
  funnelSeries(
    values.map((value, i) => ({ label: "Step " + i, value })),
    columns,
  )[0]

it("measures the biggest absolute loss and shows both conversion denominators", () => {
  const group = funnel(100, 65, 40, 10)
  // The final step loses 75% of the preceding step, but fewer people.
  expect(group.drops).toEqual([2])
  expect(group.largest).toBe(35)
  expect(group.steps[3]).toMatchObject({ width: 0.1, overall: 0.1, advanced: 0.25, lost: 30, lostWidth: 0.3 })
  for (const [index, step] of group.steps.entries()) {
    if (index) expect(step.width + step.lostWidth).toBeCloseTo(group.steps[index - 1].width)
  }
})

it("compares groups on their own entry bases and preserves numbered drill keys and tied drops", () => {
  const groups = funnelSeries(
    [
      { series: "Free", label: "1. Open", value: 8 },
      { series: "Plus", label: "1. Open", value: 300 },
      { series: "Free", label: "2. Play", value: 6 },
      { series: "Plus", label: "2. Play", value: 150 },
      { series: "Free", label: "3. Open", value: 4 },
      { series: "Plus", label: "3. Open", value: 10 },
    ],
    [...columns, "series"],
  )
  expect(groups[0].series).toBe("Free")
  expect(groups[0].drops).toEqual([2, 3])
  expect(groups[0].steps[2]).toMatchObject({ label: "3. Open", name: "Open", overall: 0.5, width: 0.5 })
  expect(groups[1].steps[1].width).toBe(0.5)
  expect(groups[1].drops).toEqual([2])
})

it("does not invent rates, losses or largest drops for unknown cells or zero denominators", () => {
  const group = funnel(8, null, 4, 1)
  expect(group.steps[1].value).toBeUndefined()
  expect(group.steps[2].advanced).toBeUndefined()
  expect(group.steps[2].lost).toBeUndefined()
  expect(group.steps[2].overall).toBe(0.5)
  expect(group.steps[3].lost).toBe(3)
  expect(group.drops).toEqual([])
  expect(funnel(0, 0).steps[1]).toMatchObject({
    advanced: undefined,
    overall: undefined,
    width: 0,
    lostWidth: 0,
  })
  expect(funnel(4, 0, 0).steps[2]).toMatchObject({ advanced: undefined, overall: 0 })
  expect(funnel(null, 4).steps[1].overall).toBeUndefined()
  expect(funnel(4, 4).drops).toEqual([])
})

it("preserves SQL order and alternate columns, suppressing conversion claims when values increase", () => {
  const [group] = funnelSeries(
    [
      { stage: "Z", total: 5 },
      { stage: "A", total: 10 },
    ],
    ["stage", "total"],
  )
  expect(group.ordered).toBe(false)
  expect(group.steps.map((s) => s.label)).toEqual(["Z", "A"])
  expect(group.steps[0].width).toBe(0.5)
  expect(group.steps[1].overall).toBeUndefined()
  expect(group.steps[1].lost).toBeUndefined()
  expect(group.drops).toEqual([])
})
