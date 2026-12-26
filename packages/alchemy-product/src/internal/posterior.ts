// Independent Bernoulli arms with uniform priors. Each posterior has unnormalized
// density p^successes (1-p)^failures. On large samples this is extremely narrow.
// Integrate relative to the mode in units of posterior standard deviation.
type Density = (z: number) => number
const nodes = [0.1834346424956498, 0.525532409916329, 0.7966664774136267, 0.9602898564975363]
const weights = [0.362683783378362, 0.3137066458778873, 0.2223810344533745, 0.1012285362903763]

function integral(f: Density, lo: number, hi: number) {
  const center = (lo + hi) / 2
  const half = (hi - lo) / 2
  let sum = 0
  for (let i = 0; i < nodes.length; i++) {
    const offset = nodes[i] * half
    sum += weights[i] * (f(center + offset) + f(center - offset))
  }
  return half * sum
}

// Eight-point Gauss–Legendre quadrature per segment, with no random draws or
// loop over users. Verify the integrated mass against the beta normalizer
// independently calculated using log-factorial remainders in stats.ts.
export function posterior(successes: number, n: number, logMass: number) {
  const failures = n - successes
  const mode = successes / n
  const mean = (successes + 1) / (n + 2)
  const sd = Math.sqrt((mean * ((failures + 1) / (n + 2))) / (n + 3))
  const start = Math.max(-40, -(successes / n) / sd)
  const end = Math.min(40, failures / n / sd)
  const density = (z: number) =>
    Math.exp(
      (successes ? successes * Math.log1p((sd * z) / (successes / n)) : 0) +
        (failures ? failures * Math.log1p((-sd * z) / (failures / n)) : 0),
    )
  const segments = Math.ceil(end - start)
  const width = (end - start) / segments
  const cumulative = [0]
  const at = (i: number) => start + i * width
  for (let i = 0; i < segments; i++) cumulative.push(cumulative[i] + integral(density, at(i), at(i + 1)))
  const mass = cumulative[segments]
  if (!Number.isFinite(mass) || Math.abs(Math.log(mass * sd) - logMass) > 1e-9)
    throw Error("Could not normalize experiment posterior")
  function quantile(probability: number) {
    const target = probability * mass
    const index = cumulative.findIndex((v) => v >= target) - 1
    let low = at(index)
    let high = at(index + 1)
    for (let i = 0; i < 48; i++) {
      const mid = (low + high) / 2
      if (cumulative[index] + integral(density, at(index), mid) < target) low = mid
      else high = mid
    }
    return Math.min(1, Math.max(0, mode + sd * ((high + low) / 2)))
  }
  function cdf(z: number) {
    if (z <= start) return 0
    if (z >= end) return 1
    const index = Math.min(segments - 1, Math.floor((z - start) / width))
    return (cumulative[index] + integral(density, at(index), z)) / mass
  }
  // Integrate the CDF of the broader distribution against the narrower PDF.
  function above(other: { mode: number; sd: number; cdf: Density }, margin = 0) {
    const f = (z: number) => density(z) * other.cdf((mode - other.mode - margin + sd * z) / other.sd)
    let sum = 0
    for (let i = 0; i < segments; i++) sum += integral(f, at(i), at(i + 1))
    return Math.min(1, Math.max(0, sum / mass))
  }
  return { mean, quantile, mode, sd, cdf, above }
}

export type Posterior = ReturnType<typeof posterior>

export function probabilityBetter(
  arm: Posterior,
  control: Posterior,
  direction: "increase" | "decrease",
  margin = 0,
) {
  const [a, b] = direction === "increase" ? [arm, control] : [control, arm]
  return a.sd <= b.sd ? a.above(b, margin) : 1 - b.above(a, -margin)
}
