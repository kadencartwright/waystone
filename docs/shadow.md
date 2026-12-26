# Rehearsing a migration with historical events

Use the [offline reducer](../scripts/shadow.mjs) to answer a narrow question. Given the variants actually observed on rendered exposures, do the proposed event definitions reproduce the expected enrollments and outcomes? It reads local files, prints JSON to stdout and does not change assignments, releases, profiles or experiment state.

From the Waystone root on Node 24.11.1 or later in the Node 24 series, run the manual fixture tests first.

```sh
node --test scripts/shadow.test.mjs
node scripts/shadow.mjs --events ./pilot.jsonl --project pilot \
  --cutoff 2026-11-02T12:30:00Z
```

The [default pilot](../packages/core/examples/share.json) uses experiment `share-v1` on `episode-share-unlocks`. To use a different release, pass its raw configuration with `--design FILE --experiment ID`. Use the version that was active for the export, including its event catalog. The reducer validates the config and imports the [event matchers](../packages/core/src/measurement.ts) and [statistical engine](../packages/core/src/stats.ts) from the running product.

## Prepare the input

Export a limited, single-project slice of [resolved events](../packages/alchemy-product/test/compat/sql/resolved_events.sql) spanning the study, including its first exposures and full outcome interval. Use a JSON array or one JSON object per line. The command reads and sorts the file in memory. It refuses rows from another project. This example produces one mature test unit and one successful conversion at the cutoff above.

```jsonl
{"project_id":"pilot","source":"browser","uuid":"v1","event":"Share Access Option Viewed","distinct_id":"demo-1","occurred_at_ms":1793534400000,"properties":{"enabled":true,"$feature/episode-share-unlocks":"test"}}
{"project_id":"pilot","source":"server","uuid":"r1","event":"Episode Access Link Creation Resolved","distinct_id":"demo-1","occurred_at_ms":1793534403000,"properties":{"outcome":"created"}}
```

- The reducer reads `properties_json` from a resolved event or accepts a `properties` object. A missing source is treated as `public`. A legacy `public` or `signed` event can only satisfy a rule that accepts either source. Never infer trusted provenance from a field inside properties.
- By default the observed variation must appear in `$feature/<flag-key>` on a matching exposure. For application instrumentation that writes `variant`, add `--variant-property variant`. Choose one consistent property for the export. A missing, boolean or unknown assignment is counted in diagnostics and skipped. The reducer never reruns targeting logic or infers an assignment from a fallback, a later event or the current profile.
- For person experiments, `distinct_id` must be the original randomization ID, consistent across exposure and outcome. A later account merge leaves historical units separate. For a legacy group experiment, include `properties.$groups[flag.group]` with the original group ID on every relevant event. Missing units are skipped.
- Duplicate event keys use project, source and UUID. The lowest `received_at_ms` wins when provided, otherwise the first copy in the file wins. The first eligible exposure with a recognized assignment opens the window. Repeated exposures to that arm do not reset it. Observations of multiple valid arms exclude that whole unit from the result.

## Check an integrated Waystone export

Use `--verified` for a trusted export of the integrated Worker's events. The JavaScript equivalent is `reduceShadow({ ...options, verified: true })`. Choose this mode or `--variant-property`, never both.

```sh
node scripts/shadow.mjs --events ./waystone.jsonl --project pilot \
  --cutoff 2026-11-02T12:30:00Z --verified --native ./report.json
```

This mode accepts only rows whose collector-assigned `source` is `browser` or `server`, including for outcomes. An eligible exposure must have a positive integer `$waystone_version` and the flag's variant in `$waystone_flags`. For example, a verified render could contain `{"enabled":true,"$waystone_version":7,"$waystone_flags":{"episode-share-unlocks":"test"}}`. For a group study, the integrated Worker supplies the group’s experiment-scoped HMAC under `$waystone_units[experimentId]` on matching captures. The reader uses that value for the exposure and subsequent outcomes from any member. Legacy PostHog properties and application labels are ignored. Subsequent outcomes can be recorded without another render.

Check `diagnostics.excludedSource` for matching event names from other sources. `missingAssignment` includes absent or malformed release metadata and missing flag keys. `unknownAssignment` counts arm labels absent from the design. The reducer trusts the exported columns and the Worker’s validation. It cannot authenticate an edited file, prove the user saw a rendered element or infer which release belongs to the selected study. Scope the export to the correct experiment and compatible release versions, especially when reusing a flag key across studies. Use accepted exposure and outcome facts to verify actual measurement credit.

## Read the comparison

An exposure in the pilot requires `Share Access Option Viewed` with the boolean `enabled` set to true. A response requires `Episode Access Link Creation Resolved` with `outcome` equal to `created` for the primary metric or `failed` for the guardrail. Each binary metric counts at most once per unit. Numeric rules deduplicate by business ID or source-scoped event UUID, sum or average within each unit, then apply the declared bounds. A mature unit with no outcomes contributes zero.

Only events through the explicit UTC cutoff participate. Eligible outcome time starts at exposure or, for an activation design, at the first qualifying trigger within the exposure window. It excludes the instant the window closes. An activation design also reconciles the exposed, activated, waiting and expired counts per variant. Event-time replay may count triggers received out of order by the live Worker. Pilot units have a 24-hour window and mature after another 30 minutes for late delivery. Pending units are counted separately. `--units` includes an optional sorted list of mature per-unit contributions without identifiers or timestamps. Treat rare numeric values and small groups as sensitive.

```sh
node scripts/shadow.mjs --events ./pilot.jsonl --project pilot \
  --cutoff 2026-11-02T12:30:00Z --variant-property variant \
  --native ./report.json
```

Use an existing JSON response from `GET /v1/pilot/experiments/share-v1` at the same cutoff for `--native`. The comparison checks the experiment definition when present, pending count when present, mature total, arm sizes, binary counts, numeric sums, event counts and clipping counts. Each delta is shadow minus native. A bare report is supported if its arm and metric keys match. A successful run with differences returns the differences as data. Check `comparison.countsMatch` and the diagnostics before making a migration decision.

## Limits

The input must already describe eligible renders. Historical event properties cannot establish that the assignment was valid for the user, the same rules were active, or all events arrived. The cutoff is based on occurrence time. The reducer has no record of D1 arrival order, rejection, release races or late admission. The lake receipt time can include a delayed export. An interrupted or stale delivery can therefore disagree with the native report. Reconcile the [accepted facts](../apps/flags/src/worker/productSql.ts) to investigate. Matching totals cannot establish identical participants, randomized assignment or causal lift. Treat the resulting statistics as migration diagnostics only.
