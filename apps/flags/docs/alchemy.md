# Managing releases with Alchemy

The infrastructure stack in [alchemy.run.ts](../alchemy.run.ts) provisions the Worker, static assets, D1 migrations, secrets and scheduled maintenance. The separate [flag stack](../alchemy.flags.ts) manages the complete configuration of one environment with an Effect-native [Alchemy resource](../../../packages/infra/src/management.ts). This permits a targeting change without redeploying the Worker. Both production stacks use Cloudflare-backed state.

1. Deploy the infrastructure once using the [installation guide](../README.md#deploy-to-cloudflare). For an existing installation, keep the same stage and both existing secrets.
2. Give the automation identity a separate environment-scoped token. An editor can submit proposals. Direct publishing requires admin access and an environment permitting direct publication.
3. Set `FLAGSTONE_ORIGIN` to the exact HTTPS Worker origin with no trailing slash, `FLAGSTONE_TOKEN` to the automation credential and `FLAGSTONE_RELEASE` to the path of a release JSON file. Inject the token through a secret store. The provider resolves it at execution time and excludes it from resource properties. Configurations and targeting data are present in Alchemy state. Keep secrets out of flag values.
4. Start with [the staging example](../examples/release.json) only in a new environment. For an existing environment, start with the complete response from `GET /v1/{environment}/config`. Preserve the observed `version`, set `environment` and add a `message`. The whole configuration replaces the previous one. Set `"review": true` to submit a proposal for independent approval instead of publishing.
5. From `apps/flags`, plan and apply with a stable, distinct stage per managed environment.

```sh
export FLAGSTONE_ORIGIN=https://flags.example.com
export FLAGSTONE_RELEASE=./examples/release.json
# Supply FLAGSTONE_TOKEN separately.
pnpm run flags:plan --stage staging
pnpm run flags:deploy --stage staging
```

The resource validates the configuration, reads the current version, skips identical content and rejects stale changes. A review returns `pending` with a review ID. A reviewer approves it in Governance. Reapplying a tracked, identical pending review reuses it. Direct publication cannot bypass a required review. A stale proposal must be rebased before it can be submitted again. As with any API client, check pending reviews after an interrupted first submission. Use Alchemy drift detection to check for out-of-band changes.

Removing the resource forgets its management. It leaves live flags, pending approvals, releases and experiments intact. To disable a flag, publish an explicit change. This retention behavior applies to the release resource only. Destroying the separate infrastructure stack can delete the database.

For an application-specific TypeScript stack, use `releaseProvider()` as the providers layer and `yield* release("Environment", origin, spec)` in the stack program. The resource accepts the same typed `ReleaseSpec` as the JSON entry point. Combine providers via `Layer.merge` if needed. The configured origin must match the target. The [local integration test](../scripts/test-alchemy.ts) runs the real Alchemy CLI against an isolated Worker with local state.

## Versioned Studio metrics

The [metrics stack](../alchemy.metrics.ts) manages Studio definitions independently of flag releases. Each [declaration](../examples/metrics.json) specifies an environment, a target revision starting at 1, and a people or SQL metric. Set `FLAGSTONE_ORIGIN` and supply `FLAGSTONE_TOKEN` for a Studio admin. The credential stays out of resource properties. The definition, including any SQL and literal filters, appears in state.

Run these commands from the flag workspace after preparing a declaration file for the target environment.

```sh
export WAYSTONE_METRICS=./examples/metrics.json
pnpm exec alchemy plan alchemy.metrics.ts --stage staging
pnpm exec alchemy deploy alchemy.metrics.ts --stage staging
```

Supply one entry per environment and metric key. Reapplying the same revision and definition reuses the published metric. Change the revision to the next integer when editing the definition or pinning updated model versions. Conflicting content for a published revision or a gap in the revision sequence fails the apply. Earlier revisions, model pins and both generated reports remain available after updates or resource removal.

Use `metricProvider()` in a custom Alchemy stack and declare a resource with `yield* metric("Listeners", origin, declaration)` from [the management provider](../../../packages/infra/src/management.ts). The outputs include the metric key, revision, definition digest, model pins and versioned member and count queries. Publish the metric before releasing an experiment that references it.
