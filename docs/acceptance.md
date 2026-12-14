# Waystone migration criteria

Waystone combines Analytics, Flags, Experiments, Warehouse, Queries and Insights. Use Cloudflare primitives, Effect and Alchemy. Keep flag evaluation available when historical reads and sinks are down. Keep current assignments with their original provider until those studies finish. The pilot can run locally. A passing local suite establishes behavior on test data only.

## Product decisions

| Decision | Implementation and evidence still needed |
| --- | --- |
| Reusable connectors plus organization-specific integrations | [Iceberg publishing](iceberg.md) supports HTTPS cursor feeds and R2 pages. Four field mappings cover the listener exports. Direct vendor extraction, upstream change tracking, automatic schema evolution and a complete historical reconciliation still need work. |
| Versioned shared metrics | [Studio](studio.md#shared-metrics) and [Alchemy](../apps/flags/docs/alchemy.md#versioned-studio-metrics) publish count and membership queries. Dashboard tiles, endpoint keys, frozen eligibility and prospective binary event outcomes pin revisions. SQL-derived metrics can define eligibility. Arbitrary historical SQL outcomes and continuously refreshed warehouse audiences still need work. |
| Bayesian and sequential experiments | [Statistics](../apps/flags/docs/statistics.md) documents the binary Bayesian option, sequential default, activation and secondary outcomes. Compare original assignment populations, exposure, exclusions and maturity independently of inference. |
| Conservative consent and identity behavior | Preserve the original study unit, quarantine disputed links, allow essential reads without new measurement, signal stale inputs, block incomplete freezes and track [erasure](privacy.md) through external reconciliation. Historical copies and backups require independent cleanup. |
| Flag authoring and developer testing | Use [Draft 2020-12 validation](../apps/flags/docs/schemas.md) within the documented Worker limits and [personal development overrides](../apps/flags/docs/sdks.md#personal-development-overrides). Stale flag automation and repository usage scans are outside the selected scope. Application permissions remain deferred. |
| Three independent savings targets | [Measure the same workload and period](cost.md#test-the-three-10-targets-against-measured-bills). Analytics, flags and the whole platform must each cost at most one tenth of their equivalent PostHog bill. Count Studio, shared resources, recovery, retries and retention in the total. Each target remains unverified. |

## Evidence required before changing traffic

1. **Series Analytics**. Rebuild from the same SQL Server, Mixpanel, R2 and Sanity cutoffs. Compare exact monthly, weekly and daily unique listeners plus related-resource clicks for two populated series and one empty series. Exercise out-of-order corrections, duplicates, day boundaries and failed refreshes. Check the [application adapter](series-analytics.md) with real station authorization. Demonstrate the 15-minute cadence, a published snapshot no more than 20 minutes old and cold queries within five seconds. The full-size synthetic test covers page delivery only.
2. **Year in Review**. Run the [saved definitions](examples.md#year-in-review) at the same production cutoff. Reconcile the ordered one-hour funnel, host, year, completed and incomplete mature cohorts, follow-up listening and checkout attribution. Verify complete history beyond the local retention window.
3. **Share and Unlock**. Use the [shadow comparison](shadow.md) with the original provider serving. Reconcile the two cohort rules, account list, plan, test exclusions, multiple-variant handling, first exposure, late outcomes and mature denominators. Keep the simplified demo separated from the actual eligibility rules. Exercise the approval path and document any differences in conclusions.
4. **Operations and cost**. Test actual stream commits, table isolation, deletion, a failed refresh, delayed delivery, recovery and peak load in an isolated stage. Record versioned evidence for each of the three cost checks. No migration or production rollout follows automatically from passing a check.
