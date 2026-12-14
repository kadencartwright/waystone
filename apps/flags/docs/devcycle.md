# Using Flagstone for DevCycle workflows

**Flagstone 0.3 covers grouped multivariate flags in Effect, TypeScript, .NET and browser applications.** It does not cover all of DevCycle. The most important migration questions are where assignments run, who can publish and which events need to be measured. This review compares Flagstone's implementation with public DevCycle documentation checked on December 13, 2026. It does not test DevCycle account settings or plan entitlements.

## Try a checkout offer

DevCycle's [variations](https://docs.devcycle.com/platform/feature-flags/variables-and-variations/variations/) bundle several [variables](https://docs.devcycle.com/platform/feature-flags/variables-and-variations/variables/) into one assignment. Flagstone calls each bundle a **variant**. Use one flag for settings that must change together. Four independent flags could otherwise offer a week in the button text and grant a month in the billing code.

Load the sample in an empty local environment and open **Variables**. The [checkout-offer flag](../../../packages/core/src/sample.ts) serves these combinations.

| Variable | Standard checkout | Weekly trial | Monthly trial |
| --- | --- | --- | --- |
| `checkout-label` (string) | Subscribe | Try a week | Try 30 days |
| `show-badge` (boolean) | false | true | true |
| `trial-days` (number) | 0 | 7 | 30 |
| `badge-style` (JSON object) | `{}` | `{"tone":"blue"}` | `{"tone":"green"}` |
| Staff preview | 0% | 0% | 100% |
| Pro teams with 5+ seats | 0% | 50% | 50% |
| Everyone else | 60% | 25% | 15% |

Rules are evaluated from the top. In **Simulator**, run the sample context. Visitor `visitor-42` receives the weekly trial through the Pro teams rule. Change `attributes.staff` to `true` and run again to see all four values switch to the monthly offer. The sample uses the visitor ID for assignment even though eligibility depends on the workspace. Set **Bucket by group** to `workspace` and use shared eligibility criteria if every member must have the same experience.

## Create a flag and test it

1. Choose **Variables → New multivariate flag**. Give the flag a key. Each column is one variant with a stable key, optional display name and weight. Edit the starter variants or duplicate a column and adjust individual cells. Use **Split evenly** to distribute fractional percentages exactly.
2. Add rows for the variables the application reads. A variable key has one owning flag in this environment. Every column must provide every row, including columns at 0%. A JSON variable holds an object and can contain nested arrays or nulls. Use raw JSON payload mode for a top-level array or null.
3. Under **Targeting**, choose **Weighted split** for the flag's default allocation, one specific variant for a preview, or **Custom split** for a different allocation on that rule. Each split totals 100%. A new column starts at 0% so it cannot take traffic until explicitly allocated. Removing a column spreads its weight evenly among the remaining variants. Check the [allocation details](targeting.md#named-variables-and-audience-splits).
4. To measure a randomized test, give every variant positive traffic and use **Weighted split** on every rule. Choose **Experiment → Set up experiment**, set an ID, control, primary event and optional guardrails. Choose binary, sum or average aggregation. Numeric outcomes require bounds. The experiment ID enters the assignment hash, so some visitors can change variants. A single allocation across audiences keeps the expected sample ratio defined and prevents different audience mixes from distorting the comparison.
5. Save the draft. Compare representative contexts in **Simulator → Compare release impact**, review the result and publish. Log exposure once when the bundle is served, including control, then track outcomes as described in the [measurement contract](api.md#measurement-contract). Reading variables sends no events.
6. When ready to finish, open **Experiment**, select **Variant to keep** and choose **End and serve variant**. Review and publish the draft. The selected column then gets 100% of matching traffic. The old exclusion layer is removed. The enabled switch, rules and raw fallback remain in place. The report remains available by ID and existing participants can convert until their windows close. For a temporary pause, disable the flag instead.

## Read several values together

After [installing and configuring the server SDK](../README.md#integrate-a-backend), evaluate the flag once. Filtering takes flag keys. The reader uses variable keys.

```ts
import { variablesFor } from "@waystone/server"

const result = await flags.evaluate(context, { keys: ["checkout-offer"] })
const offer = variablesFor(result)
const label = offer.variableValue("checkout-label", "Subscribe")
const days = offer.variableValue("trial-days", 0)
const badge = offer.variable("show-badge", false)
const style = offer.variableValue("badge-style", {})
// badge.value is the boolean. Check badge.isDefaulted and badge.reason for diagnostics.
```

For compile-time checking, choose **Variables → Download TypeScript** and save the file in your backend. The download includes keys and types from the entire draft, omitting values and targeting. Regenerate it when the contract changes. Check it against the published environment your application uses.

```ts
import { readVariable } from "./flagstone-variables.js"

const days = readVariable(result, "trial-days", 0)
// An unknown key or a string default here is a TypeScript error.
```

For local reads, call `await flags.refresh()` explicitly. Use `flags.variableValue(context, "trial-days", 0)` for one value or `variablesFor(flags.local(context))` for a consistent set of decisions at one instant. The SDK never sends an extra request per variable. An explicit remote call or refresh can throw, so handle network errors in your application. See [default handling](api.md#variable-reads) for the distinction between a code default and a flag fallback.

## Capability review

| DevCycle workflow | Flagstone 0.3 | Remaining gap |
| --- | --- | --- |
| [Grouped variations](https://docs.devcycle.com/platform/feature-flags/variables-and-variations/variations/) and [random distributions](https://docs.devcycle.com/platform/feature-flags/targeting/random-variations/) | Typed values, named columns, duplication, fixed delivery, default and per-rule splits, exact totals | Limits of 32 variants and 64 variables per flag, with a 512 KiB release request limit. Assignment hashes differ. |
| [Code defaults](https://docs.devcycle.com/platform/feature-flags/variables-and-variations/variable-defaults/), [TypeScript](https://docs.devcycle.com/sdk/server-side-sdks/node/node-typescript/) and [schemas](https://docs.devcycle.com/platform/security-and-guardrails/variable-schemas/) | [Draft 2020-12 variable schemas, local references and RE2 patterns](schemas.md), code defaults and generated TypeScript | No remote references or AI schema generator. Unsupported assertions are rejected. |
| [Environments](https://docs.devcycle.com/platform/account-management/environments/) and [SDK visibility](https://docs.devcycle.com/platform/security-and-guardrails/sdk-visibility/) | Independent configurations, histories, team credentials, server keys and [browser visibility](delivery.md) per flag | No project-wide catalog. Use separate [Alchemy stages](alchemy.md) to promote configurations. |
| [Targeting](https://docs.devcycle.com/platform/feature-flags/targeting/targeting-overview/), [custom randomization](https://docs.devcycle.com/platform/feature-flags/targeting/randomize-using-custom-property/) and [rollouts](https://docs.devcycle.com/platform/feature-flags/targeting/rollouts/) | Nested segments, prerequisites, group or per-rule property bucketing, fixed allocations, linear ramps and stepped schedules | No managed [EdgeDB](https://docs.devcycle.com/platform/feature-flags/targeting/edgedb/) equivalent. Supply the context at evaluation. |
| [Feature experiments](https://docs.devcycle.com/platform/experimentation/feature-experimentation/) and [metrics](https://docs.devcycle.com/platform/experimentation/creating-and-managing-metrics/) | Multi-arm tests, exclusion layers, [binary conversions, bounded sums and averages](statistics.md), revenue, metric reuse, guardrails, sample planning and anytime-valid inference | Definitions are copied into immutable studies. No observational reporting across arbitrary groups. |
| [SDK coverage](https://docs.devcycle.com/sdk/) and [OpenFeature](https://docs.devcycle.com/integrations/openfeature/) | [Effect, TypeScript and .NET server SDKs](sdks.md), [browser SDK](delivery.md) and OpenFeature server and web providers | Browser refresh uses polling. No native mobile SDKs. The .NET SDK evaluates remotely. |
| [Self-targeting](https://docs.devcycle.com/platform/testing-and-qa/self-targeting/), [live events](https://docs.devcycle.com/platform/testing-and-qa/debug-tools/live-events/), [reach](https://docs.devcycle.com/platform/feature-flags/variables-and-variations/feature-flag-reach/) and [evaluation lookup](https://docs.devcycle.com/platform/testing-and-qa/debug-tools/evaluation-lookup/) | [Personal development overrides](sdks.md#personal-development-overrides), simulator, preview rules, before/after cohort comparison and [opt-in remote history, reach and subject lookup](delivery.md#evaluation-history) | Overrides use the TypeScript server client or [signed local browser sessions](delivery.md#local-development-previews). Sampling, retention and local reads limit coverage. |
| [Permissions](https://docs.devcycle.com/platform/security-and-guardrails/permissions/), [approvals](https://docs.devcycle.com/platform/security-and-guardrails/approval-workflows/) and [audit log](https://docs.devcycle.com/platform/security-and-guardrails/audit-log/) | [Named environment roles, two-person approvals and audit log](governance.md), versioned history, restore and experiment locks | Manual token distribution and revocation. No SSO or identity federation. |
| [Lifecycle](https://docs.devcycle.com/platform/feature-flags/status-and-lifecycle/), [stale notifications](https://docs.devcycle.com/platform/feature-flags/stale-feature-notifications/) and [code usage](https://docs.devcycle.com/integrations/github/feature-usage-action/) | Enable, disable, remove and restore flags | No lifecycle automation, stale-flag alerts or repository usage discovery. |
| [CLI and MCP](https://docs.devcycle.com/cli-mcp/), [webhooks](https://docs.devcycle.com/platform/extras/webhooks/) and [Terraform](https://docs.devcycle.com/integrations/terraform/) | Management API, [Alchemy infrastructure and release resource](alchemy.md), [signed webhooks](delivery.md#release-webhooks) | Alchemy is the IaC interface. The [Studio MCP server](../../../docs/mcp.md) reads direct flag history. Flag writes and DevCycle import are outside its scope. |

## Migration decisions

- **Start with one backend-only flag.** Recreate the variants and compare representative contexts, missing attributes and defaults. The [DevCycle hierarchy](https://docs.devcycle.com/essentials/feature-hierarchy/) and [Flagstone hashing protocol](targeting.md#reproducible-assignment) differ. Matching percentages do not preserve individual assignments. Complete any live experiment on its original platform or start a fresh study with a new ID.
- **Upgrading Flagstone 0.1 or 0.2** requires updating snapshot consumers to 0.3 before publishing the new fields. The old validator rejects unknown fields. Existing raw flags still work without conversion. **Use typed variables** preserves compatible, identically shaped object payloads. Other conversions wrap the old value inside a named object. Update raw readers in advance because an object containing a false boolean is still truthy. For an existing experiment, use a new experiment ID for any design change.
- **Check measurement coverage.** Verify the sampling and retention rate with the [cost model](cost.md). Keep trusted revenue measurement on the server. Local snapshot decisions never produce remote evaluation records.
