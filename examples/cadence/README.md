# Cadence

An offline audio-learning and creator membership reference app built with Effect UI, Effect HTML and `@waystone/alchemy-product`. The listener, creator studio and operations inspector share one Worker and one browser SDK.

## First minute

Use the linked workspace dependencies, Bun and pnpm. Run these commands from this directory.

```sh
pnpm build
pnpm smoke
pnpm test
pnpm typecheck
PORT=8787 bun src/worker/index.ts
```

Open [Cadence](http://127.0.0.1:8787/). For the Alchemy development lifecycle, stop the standalone server and run `pnpm dev`. It builds the SPA and starts the same Bun process using a local Command.Dev resource. The stack refuses deployment. Rebuild after frontend changes.

1. **Listen** as Free. Choose a Pro episode and select **Show my upgrade offer**. The response to the interaction updates the SDK and changes the follow-up to **Unlock the full series**. Activate Pro to exercise the Domain subscription projection. Select a preview to hear a short, original spoken excerpt generated offline with eSpeak NG. The minute counts describe the fictional full lessons. **Finish episode** simulates reaching the end.
2. **Growth studio** compares matching episodes with the rest of the catalog. Combine tags and metadata, expand a lesson row, download CSV, inspect the SQLite funnel and Basin SQL, then propose an arm and approve as reviewer. Choose a series to issue a five-minute report link or run its delivery jobs.
3. **Live ops** shows measured event rows and operational changes, including setup. Run a burst or send 50 heartbeats in the player. Open the event console, call the hosted MCP funnel tool, or erase a listener from the library footer and inspect the Vault result.

## Rehearse at scale

Run `bun run sim` from this directory for a local check of the SDK, Effect UI, consent, retries and delayed delivery. For the 5,000-session run with real local Iceberg snapshots, use `bun run sim --full --paced --iceberg`. Both write an interactive report and machine-readable results under `.local/sim/`. See the [simulation guide](sim/README.md) for offline prerequisites, workload definitions and limits.

## Data and trust boundaries

- The 14-day fixture contains 120 listeners and 6,785 events. The explorer, funnel and creator reports read this snapshot. The experiment scorecard combines fixture and live renders. Live counters exclude the fixture. Shares and completions use starts as their denominator. Upgrade assists count subscriptions per locked click. A dash means there was no denominator.
- Browser capture validates the event schema and current consent epoch. Ordinary telemetry goes directly to the local lake. Matching rolling events also update membership and return decisions in the capture response. Only a Domain activation can enter the paid cohort. A verified server event establishes ownership. Domain projections allow only plan or reason code.
- The share prompt enrolls a listener once upon render in the 80% pilot. The scorecard counts shares within 24 hours of first render. It is descriptive and makes no statistical significance claim. ReviewGate uses a local management adapter. The Domain review checks the reviewer and the app checks the evidence revision before applying the promoted plan. The pilot boundary survives promotion.
- Creator grants bind the series, expiry and revocation epoch. The last seven complete Chicago calendar days must be covered. Missing coverage or a snapshot older than 20 minutes returns 503. Restart to regenerate the fixture. Weekly digests and daily alerts below 25 unique listeners use an in-memory outbox.
- The MCP endpoint at `/_product/mcp` supports Streamable HTTP initialization and the schema-checked `CadenceApi_ConversionFunnel_ask` tool. The local adapter checks host and same-origin browser requests before forwarding to the internal MCP router.

## Local limits

All state resets on restart. Demo personas, operator access, editor and reviewer roles are simulated. The app starts each persona with analytics consent for demonstration. Keep it on loopback. Preview URLs are public demo assets. No billing, email or cloud service is contacted.

Both the D1 adapter and the separate Basin Iceberg simulator use SQLite. The meters count local rows and changes, not cloud billing units. The Worker serializes requests and drains trusted captures locally. The test Vault shreds a subject key after blocking collection and removing operational profiles, cohorts and enrollment. The terminal result is `operationally_purged`. Historical lake copies remain and no physical history verification is claimed.
