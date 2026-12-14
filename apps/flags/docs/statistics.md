# Running an experiment with binary and numeric outcomes

Choose one primary outcome, any safety metrics, an attribution window, the inference method and a minimum mature sample per arm **before launch**. Use a fresh experiment ID for a changed design. Each randomized unit gets one vote. When randomizing by organization, record a conversion if any member meets the criterion. Large organizations carry the same weight as small ones.

## Choose the inference method

Under **Experiment → Inference method**, choose one method before publishing. The stored design and the event mappings are immutable for a given experiment ID.

- **Sequential** is the default and accepts binary and bounded numeric outcomes. Its simultaneous confidence intervals account for repeated looks.
- **Bayesian** accepts binary outcomes. It reports conversion-rate credible intervals and the posterior chance of an improvement against control in the selected direction. Its probabilities are conditional on the declared model and observed data. They have no time-uniform frequentist coverage guarantee.

Use `"inference": "bayesian"` in a flag's experiment to opt in programmatically. The default is `"sequential"`. Numeric metrics in a Bayesian design fail validation. The inference method never changes the randomization hash for a study in progress. To run a new design use a fresh ID and review its assignment impact.

## Choose a metric

In **Experiments**, create an experiment and open its **Experiment** tab. Choose an aggregation for the primary metric and each guardrail. **Copy a metric…** copies an existing definition from an experiment in this environment's draft. The copy is independent. Check the direction and threshold when moving a metric between primary and guardrail roles. A changed definition on a published study requires a new experiment ID.

Use `secondary` for descriptive metrics such as engagement or downloads. These appear beside the primary and guardrails, with their own intervals across arms for each metric. They never change the primary or guardrail intervals, sample-size plan, minimum count, decision or review eligibility. The shared metric shape includes a threshold field, which is ignored for secondary results. Use zero when authoring a new secondary metric in JSON. Use up to 17 distinct metric keys across the three roles.

| Aggregation | One unit contributes | Typical use |
| --- | --- | --- |
| `binary` (default) | 1 if the event occurred at least once, otherwise 0 | Checkout completion or any error |
| `sum` | Sum of the unit's distinct event values, bounded after summing | Net revenue per assigned account, including refunds |
| `average` | Arithmetic mean of the unit's distinct event values, bounded after averaging | Average latency per assigned account |

**Each mature unit has equal weight.** Both numeric metrics contribute zero for an exposed unit without an event. For example, if three units record [10, 30], [100] and no observations, the per-unit averages are 20, 100 and 0. Their arm mean is 40. An average over just the three observed events would answer a different question. When missing measurements should not represent zero, such as missing latency telemetry, verify complete instrumentation or choose a different metric before drawing conclusions.

Declare a numeric lower bound (`min`, default 0) and upper bound (`max`, required) before launch. Use distinct, finite bounds within ±10¹² that include zero. Higher totals are capped at the upper bound and lower totals are floored at the lower bound. These limits define the outcome being estimated. The report tracks the number of affected units. A wider range can require more samples. If refunds can outweigh sales, choose a negative lower bound. An optional three-letter uppercase `currency` is a display label. Use the same currency and denomination for all submitted values, bounds, assumptions and thresholds. There is no currency conversion. Use integer minor units without a currency label when tracking amounts in cents. The statistical pipeline uses floating-point arithmetic and is unsuitable for financial reconciliation.

A checkout study could use this design, with a target gain of more than USD 2 per assigned unit and a guardrail that tolerates less than a half-percentage-point increase in the failure rate.

```json
{
  "id": "checkout-revenue-v1",
  "control": "standard",
  "windowHours": 24,
  "minPerArm": 500,
  "primary": {
    "key": "revenue",
    "aggregation": "sum",
    "min": -25,
    "max": 250,
    "currency": "USD",
    "direction": "increase",
    "threshold": 2
  },
  "guardrails": [
    { "key": "checkout-failed", "direction": "decrease", "threshold": 0.005 }
  ]
}
```

After recording the assigned exposure with the [server SDK](api.md#measurement-contract), send each completed business event with a stable ID. This example uses the promise client. Use the original experiment and unit on later events, including refunds.

```ts
await flags.track("checkout-revenue-v1", "revenue", unit, { value: 49.95, eventId: "order-839" })
await flags.track("checkout-revenue-v1", "revenue", unit, { value: -5, eventId: "refund-286" })
```

A numeric event needs both a finite `value` within ±10¹² and a nonblank `eventId` of at most 256 characters. Reuse the same ID for retries. Each environment, experiment, unit and metric has an independent ID namespace. The first accepted value wins even if a retry sends a different value. Send corrections to a sum as separate signed events with distinct IDs. Binary events omit both fields.

D1 checks eligibility and the attribution window at insertion. Each accepted numeric event adds a row with a keyed hash of its ID, the pseudonymous enrollment key, metric position and submitted amount. Binary outcomes still set a single bit on the enrollment. Reports aggregate numeric events in D1 before combining with binary data. Expect one additional write per accepted numeric event, extra storage and more reads per report. Plan retention and check the [cost model](cost.md) for your event volume.

## Reading the report

- `total` and each arm's `n` include units only after the full `windowHours` has elapsed. Early conversions and nonconversions enter the report together. A unit counts at most once per metric.
- Binary metrics report `conversions` and fractional `rate` with fractional `lower` and `upper` bounds. An empty arm has a null rate and bounds `[0, 1]`.
- Numeric metrics report `aggregation`, `events` (distinct observations), `clipped` (units affected by the bounds), `sum` (total of bounded unit outcomes) and `mean` (`sum / n`). Empty arms have a null mean and the full configured bounds. `lower`, `upper`, thresholds and differences are in the original units.
- `delta` always means treatment minus control. Its bounds use opposite confidence endpoints, `[treatment.lower - control.upper, treatment.upper - control.lower]`.
- A primary `threshold` of `0.02` with direction `increase` requires an improvement exceeding two percentage points. A refund guardrail with direction `decrease` and threshold `0.005` tolerates an increase below half a percentage point. The sample must establish safety for every guardrail. A zero margin requires evidence of an improvement.

| Decision | Meaning |
| --- | --- |
| `control` | The prespecified reference arm. |
| `invalid` | The allocation check failed. Investigate before using the comparison. |
| `collect` | Control or treatment is below `minPerArm`, or uncertainty straddles a decision boundary. |
| `reject` | The full interval misses the practical target or demonstrates harm beyond a guardrail margin. |
| `ship` | The entire primary interval clears the target and all guardrails clear their margins. |

Recommendations never change rollout. Several arms may qualify. Each comparison is against the same control, so qualifying arms have no implied ranking.

## Bayesian binary outcomes

With independent Bernoulli units and independent uniform priors across arms, a cell with `x` conversions and `n` mature units has a [Beta(x + 1, n − x + 1) posterior](https://www.evanmiller.org/bayesian-ab-testing.html). The observed `rate` is still `x/n`. The `posteriorMean` is `(x+1)/(n+2)`. An unobserved arm shows the original empty bounds and no probabilities.

For each challenger, `probabilityBetter` estimates the chance that its true conversion rate exceeds control's for an increase metric, or is below control's for a decrease metric. This is a pairwise comparison against control. It ignores the practical threshold and does not rank all variants. A high value can coexist with rejection when a statistically convincing gain falls short of the required business target.

For the decision, each arm and decision metric receives an equal-tailed interval with tail mass `0.05 / (2 × arms × decision metrics)`. Subtract opposite endpoints to bound the treatment difference. This conservative rule reserves uncertainty for all primary and guardrail rates. Use the same signed target, minimum sample size and allocation checks as in sequential mode. A new posterior is computed on each look. Never interpret a series of Bayesian looks as a 5% false-positive guarantee.

The [implementation](../../../packages/core/src/posterior.ts) integrates the beta density in standardized coordinates using Gauss–Legendre quadrature. It checks the integrated mass against a second log-factorial calculation. The numerical approximation uses a fixed 40-standard-deviation cutoff in each direction and requires no random seed. [Tests](../../../packages/core/test/bayesian.test.ts) compare closed-form probabilities and endpoints through billion-unit samples. No equivalence to an external provider's prior, stopping rule or statistical output has been established.

## Sequential repeated looks and simultaneous coverage

### Binary conversions

For each arm and binary metric, let `x` denote successes among `n` mature units. For candidate conversion probability `p`, the evidence against `p` is the ratio of a uniform beta mixture to its likelihood under `p`.

```text
E(p) = Beta(x + 1, n - x + 1) / (p^x (1-p)^(n-x))
```

Under independent Bernoulli outcomes with a fixed success probability, this is a nonnegative test martingale for interior `p` and a supermartingale at the endpoints. Ville's inequality bounds the probability of ever reaching `1 / error` by `error`. Flagstone inverts this test to obtain an interval at each look and allocates `error = 0.05 / (arms × metrics)` to each cell. The union bound gives at least 95% simultaneous coverage across these rates, the derived differences and all looks within this experiment. Metrics can be correlated. The cost is wider intervals, especially with many safety metrics. This follows the multinomial construction in [Lindon and Malek, §2](https://papers.neurips.cc/paper_files/paper/2022/file/12f3bd5d2b7d93eadc1bf508a0872dc2-Paper-Conference.pdf), specialized to two categories.

The [implementation](../../../packages/core/src/stats.ts) uses bisection in log space. It separates the log likelihood at the observed rate from small log-factorial remainders using [Stirling's expansion](https://dlmf.nist.gov/5.11). This avoids direct factorial overflow. The [tests](../../../packages/core/test/stats.test.ts) check exact small-count results and propagate probability mass across repeated looks.

### Bounded numeric outcomes

The numeric method uses the [two-sided normal mixture boundary from Howard et al., equation 14](https://projecteuclid.org/journals/annals-of-statistics/volume-49/issue-2/Time-uniform-nonparametric-nonasymptotic-confidence-sequences/10.1214/20-AOS1991.pdf). First map every bounded per-unit outcome to `[0, 1]`. For a candidate normalized mean `p`, write `S` for the sum of normalized observations minus `n × p`. Under a stable conditional mean, Hoeffding's lemma gives an exponential supermartingale at every fixed real `λ`. Mixing over a centered normal distribution of precision `1/4` gives the following evidence and normalized confidence radius.

```text
E(p) = exp(2 × S² / (n + 1)) / sqrt(n + 1)
r(n) = sqrt((n + 1) × log((n + 1) / error²)) / (2n)
```

Multiply the radius by `max - min`, center it at the observed arm mean and intersect with the original bounds. The mixture is over betting parameters. Individual outcomes may be skewed, discrete or continuous. The same family-wide error budget covers every binary and numeric cell at every look. The [numeric tests](../../../packages/core/test/numeric.test.ts) verify boundary inversion, repeated looks, mixed guardrails and rescaling. [Worker tests](../test/numeric-worker.test.ts) check deduplication, clipping, missing events and attribution.

### Sample ratio mismatch

The allocation test uses the same method with one category per variant. For counts `n_i`, intended weights `w_i` as fractions and `k` arms, its evidence is

```text
E = (k-1)! × product(n_i!) / ((sum(n_i)+k-1)! × product(w_i^n_i))
```

`srm.pValue` is `min(1, 1/E)` at the current look. Under independent random assignment with those fixed weights, the chance of **ever** seeing a value at or below `0.001` is at most 0.1%. This is a separate diagnostic. It can rise again, and the report does not retain previous alerts. Investigate every crossing for dropped events, unequal eligibility or changed unit identifiers. A passing check cannot rule out every source of bias.

## Planning traffic

Use the exported `plan` helper with assumed control and treatment rates for binary outcomes and bounded per-unit means for numeric outcomes. It assumes the same scenario for each challenger.

```ts
import { plan } from "@waystone/core/stats"

const estimate = plan(experiment, variants, {
  revenue: { control: 20, treatment: 28 },
  "checkout-failed": { control: 0.02, treatment: 0.015 },
}, 0.8)
```

`perArm` is a conservative target for **every** arm. `total` projects the traffic needed for the smallest arm to reach this count in expectation. Allow extra time for random imbalance, targeting and the attribution window. An assumed effect that fails to clear a gate, or a count beyond the supported integer range, returns `null`.

The plan considers only decision metrics. Bayesian binary designs use a conservative credible radius `sqrt(log(2C/0.05)/(2(n+1)))`. The [incomplete beta identity](https://dlmf.nist.gov/8.17#E5) expresses each posterior tail as a binomial tail with `n+1` trials. Applying Hoeffding's bound to each tail gives this radius about the observed rate. The 80% power setting concerns the chance of passing the decision gates under the assumed data-generating scenario.

For `C = arms × decision metrics` and requested power `1-β`, a one-sided [Hoeffding bound](https://ai.stanford.edu/~gwthomas/notes/concentration.html) limits adverse sampling error in every cell at a planned look to `s = sqrt(log(C/β)/(2n))` with probability at least `1-β`. For binary metrics, the uniform mixture likelihood divided by the maximum likelihood is at least `1/(n+1)` because a binomial point probability cannot exceed one. [Pinsker's inequality](https://pages.cs.wisc.edu/~kandasamy/courses/24fall-cs861/lectures/lec08_estimation_testing.pdf) then bounds each confidence radius by `r = sqrt(log((n+1)C/0.05)/(2n))`. For numeric metrics, use the normal mixture radius above and divide the expected clearance by the outcome range. The planner finds the smallest `n ≥ minPerArm` where `2(s+r)` is below the corresponding normalized clearance for every metric. This bounds power for the metric gates at a planned look conditional on adequate counts and valid allocation. It can substantially overestimate traffic.

## Assumptions to check

Exposure logging must cover both arms at the same point, before outcome-dependent behavior. Keep eligibility, identifiers, metric definitions, weights and the outcome window stable. Missing conversions appear as failures. Delayed, lost or selectively logged events can bias the result. Time trends, spillovers between units, changing traffic composition or repeated units under new identifiers can invalidate the model. Use a stable group ID when users interact within groups. The guarantees apply to the declared metrics and arms in one experiment. Subgroup searches, multiple experiments and post-hoc redesigns need their own error budgets.
