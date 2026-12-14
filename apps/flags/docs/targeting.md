# Targeting and allocation

A release contains a dictionary of reusable segments and an ordered list of flags. The same evaluator runs in the simulator, Worker and local SDK. The [sample release](../../../packages/core/src/sample.ts) includes a workspace rollout, a dependent flag, a two-arm experiment and a three-variant offer with named variables.

## Example

This flag gives internal testers an immediate preview. For other users it ramps access across eligible workspaces. The rollout begins on February 1 at 10% and reaches 75% on February 8. Before February 1 the initial 10% applies. Set `from` to zero to start closed.

```json
{
  "segments": {
    "eligible": {
      "all": [
        { "path": "groups.workspace.attributes.plan", "op": "in", "value": ["pro", "enterprise"] },
        { "path": "attributes.version", "op": "semverGte", "value": "2.10.0" },
        { "not": { "path": "attributes.blocked", "op": "eq", "value": true } }
      ]
    }
  },
  "flags": [
    {
      "key": "quick-search",
      "enabled": true,
      "group": "workspace",
      "fallback": "off",
      "variants": [
        { "key": "off", "weight": 0, "value": false },
        { "key": "on", "weight": 10000, "value": { "shortcut": "k" } }
      ],
      "rules": [
        {
          "name": "Preview",
          "when": {
            "any": [
              { "path": "attributes.roles", "op": "contains", "value": "tester" },
              { "path": "attributes.ip", "op": "cidr", "value": "2001:db8::/32" }
            ]
          },
          "variant": "on"
        },
        {
          "name": "Workspace ramp",
          "when": { "segment": "eligible" },
          "ramp": {
            "start": "2027-02-01T00:00:00Z",
            "end": "2027-02-08T00:00:00Z",
            "from": 1000,
            "to": 7500
          }
        }
      ]
    }
  ]
}
```

A matching context for the preview rule looks like this.

```json
{
  "id": "visitor-7",
  "attributes": { "version": "2.11.0", "roles": ["tester"] },
  "groups": { "workspace": { "id": "org-2", "attributes": { "plan": "pro" } } }
}
```

Use trusted, stable IDs. A group flag uses its group's ID by default. It returns its fallback if that group is missing, even for a preview rule or a rule with its own bucketing property. People within the same workspace can meet different eligibility criteria if those criteria depend on user attributes. For consistent treatment across a group, base eligibility on shared attributes too. Feature decisions alone cannot enforce authorization.

## Decision order

1. A disabled flag returns its fallback. A missing randomization unit also returns the fallback.
2. For an experiment with a layer, require its layer bucket to be in the half-open interval `[start, end)`. Other units receive the fallback.
3. Consider rules in order. Evaluate the condition, resolve any rule-specific assignment property, then check rollout. A failed condition, missing property or missed rollout continues to the next rule. A successful rule serves its explicit `variant` or makes a weighted draw. The first success wins.
4. If nothing succeeded, return the fallback. An empty rules array therefore enrolls nobody. Use `{ "all": [] }` for everyone.
5. An experiment includes `experiment` and the raw randomization ID `unit` only on an enrolled decision. The fallback can have the same variant key as the control. Check the enrollment fields before recording an exposure. A dependency check alone records no exposure.

Weights, rollouts and layer endpoints use integer basis points from 0 to 10,000. Weights must sum to 10,000. A zero-weight variant is available for forced delivery or fallback. Experiments require two or more positive-weight variants and disallow forced delivery. Use [personal development overrides](sdks.md#personal-development-overrides) to preview a variant without affecting experiment data.

A fixed `rollout` defaults to 10,000. Alternatively, a `ramp` linearly interpolates between the two basis-point counts, rounds down and clamps at both ends. Descending ramps are valid. Timestamps require a full calendar date, time and explicit UTC offset or `Z`. All rules on one flag with the same bucketing source share the rollout bucket. Two successive 25% rules using the same source target the same quarter. Variant draws use a separate bucket, so ramping the eligible population preserves the assignments of already eligible units.

## Named variables and audience splits

A flag can opt into typed values by declaring `variables`. Each key must be unique across the environment, including disabled flags. Every variant must provide exactly one value of the declared type per key. This applies even to a zero-weight variant. Types are `boolean`, `string`, `number` (finite) and `json` (an object with any JSON content). A flag without declarations continues to support any JSON payload. The [server SDK](api.md#variable-reads) resolves named values with code defaults. Use an optional [variable schema](schemas.md) for enums, patterns or nested data constraints. A flag’s `browser` setting defaults to false and controls [browser visibility](delivery.md).

```json
{
  "key": "offer",
  "enabled": true,
  "fallback": "standard",
  "variables": [
    { "key": "label", "type": "string" },
    { "key": "days", "type": "number" }
  ],
  "variants": [
    { "key": "standard", "name": "Standard checkout", "weight": 6000, "value": { "label": "Subscribe", "days": 0 } },
    { "key": "week", "weight": 2500, "value": { "label": "Try a week", "days": 7 } },
    { "key": "month", "weight": 1500, "value": { "label": "Try 30 days", "days": 30 } }
  ],
  "rules": [
    {
      "name": "Paid plans",
      "when": { "path": "attributes.plan", "op": "eq", "value": "pro" },
      "weights": { "standard": 0, "week": 5000, "month": 5000 }
    },
    { "name": "Everyone else", "when": { "all": [] } }
  ]
}
```

After passing a rule's rollout, a unit receives either the forced `variant`, the rule's custom `weights` or the flag's default weights. A rule may specify at most one of `variant` and `weights`. A custom split must name every variant exactly once, including zeros, and total 10,000 basis points. Rules that use the same bucketing source share the variant draw. The evaluator applies boundaries in the order of the flag's variants. Map property order, rule names, variable declaration order and variant display names do not change the draw.

An experiment may use multiple typed variants. All must have positive weight, and all rules must use the same split. Different eligibility rules, layers and rollouts can still control who enters the experiment. After enrollment, evaluating several variables together still produces only one assignment. Record a single [exposure](api.md#measurement-contract) for it.

## Property bucketing and scheduled steps

In **Targeting**, a rule can use **Bucket by property** to assign all matching visitors from the same account together, even when their visitor IDs vary. Select **Rollout schedule → Scheduled steps** for discrete percentage changes. For example, this rule releases the weekly or monthly offer to 10%, then 50%, then 100% of eligible accounts before closing the promotion. Insert it before the catch-all rule in the preceding offer.

```json
{
  "name": "Account trial promotion",
  "when": { "path": "attributes.plan", "op": "eq", "value": "trial" },
  "bucketBy": "attributes.accountId",
  "weights": { "standard": 0, "week": 5000, "month": 5000 },
  "steps": [
    { "at": "2027-03-01T09:00:00Z", "rollout": 1000 },
    { "at": "2027-03-03T09:00:00Z", "rollout": 5000 },
    { "at": "2027-03-05T09:00:00Z", "rollout": 10000 },
    { "at": "2027-03-31T09:00:00Z", "rollout": 0 }
  ]
}
```

- A rule accepts one of `rollout`, `ramp` or `steps`. Use 1–64 steps ordered by increasing instant. Each percentage takes effect exactly at its timestamp and remains in effect until the next step. Before the first step the rule serves 0%. After the last step the last percentage persists. Both increases and decreases work. Missed allocations continue to later rules, which may still serve an offer. Use a final rule that forces `standard` if no trials should be offered outside the promotion.
- Changes use the evaluation clock. There is no scheduled publish or background job. Use **Simulator → Evaluation time** to test before and after each boundary. The schedule editor displays UTC times and the simulator accepts local time.
- `bucketBy` applies to the rollout and the variant draw. Specify `id`, `groups.<name>.id` or an attribute path such as `groups.workspace.attributes.parentId`. Supported values include nonblank strings up to 256 characters, finite numbers and booleans. A missing, null, blank, oversized, array or object value skips the rule even for a forced variant or a 100% rollout. Subjects remain aligned while the property value, type, path, allocation boundaries and flag identity are stable. Use high-cardinality, trusted identifiers. A boolean has only two possible buckets.
- Experiments support scheduled steps. Their randomization and exposure attribution require one subject or group identity for the whole experiment. Remove any per-rule `bucketBy` overrides before starting a test. A published experiment's schedule is part of its fixed design.

## Expressions

Combine `all`, `any`, `not`, `segment`, `{ "flag": "other-key", "variant": "on" }` and leaf comparisons. An empty `any` never matches. A prerequisite compares the actual delivered variant, including a fallback. The validator checks the full graph for missing references and cycles before publishing.

Paths start with `id`, `attributes`, `groups.<name>.id` or `groups.<name>.attributes`. Use periods for nested fields and array indices, for example `attributes.history.0.event`. A field name containing a literal period cannot be selected this way. Only own properties are visible.

| Operator | Expected value and behavior |
| --- | --- |
| `eq`, `neq` | Strict JSON scalar equality or inequality, including null |
| `in`, `notIn` | Nonempty array of scalars tested against one scalar |
| `gt`, `gte`, `lt`, `lte` | Finite numbers only |
| `exists` | Boolean. Explicit null counts as present |
| `contains` | Exact array element, or case-sensitive substring for strings |
| `startsWith`, `endsWith` | Case-sensitive string prefix or suffix |
| `semverGte`, `semverLt` | Strict three-part SemVer, numeric prerelease ordering, ignored build metadata |
| `cidr` | IPv4 or IPv6 address within a network of the same family. IPv4 uses decimal dotted quads without leading zeros |

Missing fields fail every comparison except `exists: false` (written as `"op": "exists", "value": false`). An enclosing `not` still negates the result. Include an explicit presence test when missing data should exclude a unit.

## Reproducible assignment

The assignment protocol uses SHA-256 over the UTF-8 bytes of JavaScript's compact `JSON.stringify` of a tuple of strings.

- Rollout and variant draws use `["flagstone/v1", domain, flag.key, salt, experimentId, groupName, unitId]`, with domain `rollout` or `variant`.
- Explicit `bucketBy` ID paths use the same tuple as equivalent subject or group defaults. For any other custom property path, replace `groupName` with `"property:" + path` and `unitId` with `JSON.stringify(value)`. The numeric value `7` and string `"7"` therefore have distinct inputs. The [property and schedule tests](../../../packages/core/test/targeting.test.ts) include fixed bucket examples.
- Layer draws use `["flagstone/v1", "layer", layer.key, groupName, unitId]`. Flags sharing a layer must use the same kind of unit and disjoint ranges. Gaps keep traffic out of the assigned experiments. Reserve those ranges until the associated studies end.
- Missing salt, experiment ID or group name becomes an empty string. Changing any tuple element can reshuffle users. Changing the order or weights of variants can move their boundaries even with the same draw.

Read big-endian unsigned 32-bit words from the digest in order. Divide the first word below 4,294,960,000 by 429,496 and round down. This gives 10,000 equally sized buckets. If every word is rejected, hash the raw digest and repeat. A unit passes a rollout when its bucket is strictly below the rollout count. Weighted allocation selects the first cumulative weight strictly above its independent draw. The [engine tests](../../../packages/core/test/engine.test.ts) include cross-runtime test vectors and a rejected first word.

## Validation and diagnostics

Use `validateConfig` once per snapshot and `validateContext` for each untrusted input before calling the pure `evaluate` function. The optional `now` is Unix time in milliseconds. Pass `keys` to restrict output. Unknown keys are omitted. With `explain: true`, each decision includes a bounded trace of evaluated paths, rule names and buckets. Traces omit compared context values but still expose targeting details. Keep full snapshots, decisions with raw unit IDs, and explanations on trusted systems.

Config identifiers start with an ASCII letter or digit and may include letters, digits, underscores, hyphens and periods, up to 96 characters. Group names omit periods. The names `__proto__`, `prototype` and `constructor` are reserved. Subject and group IDs must be nonblank strings of at most 256 characters. The engine allows up to 1,000 flags, 256 segments, 128 rules per flag, 32 variants and 64 variables per flag, 10,000 expression nodes, 16 levels of nesting within one expression and 24 entries per dependency chain. Request body limits can be reached earlier.
