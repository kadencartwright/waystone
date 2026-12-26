# Checkout experiment

## Run locally in 60 seconds

With Bun, pnpm and the workspace dependencies already linked, run these commands from the repository root.

```sh
cd examples/checkout-experiment
pnpm smoke
pnpm test
pnpm typecheck
```

Smoke calls the Worker through local Request and Response objects against fresh in-memory SQLite. It runs the same migration and SQL as the D1 binding. No account, tokens, server or network requests are needed.

```json
{ "evaluations": 3, "enrollments": 2, "buyers": 1, "credited": 1 }
```

| Shopper | Action                                                                   | Result                                             |
| ------- | ------------------------------------------------------------------------ | -------------------------------------------------- |
| s10     | Prefetches an eligible checkout and leaves                               | Evaluation only                                    |
| s4      | Renders control and starts checkout                                      | One enrollment                                     |
| s3      | Renders treatment, starts checkout and pays twice with the same order ID | One enrollment, one buyer and one credited outcome |

## What the example proves

Two pitfalls for teams using PostHog are counting a prefetched flag as an exposure and changing the split while a study is running. Here the server stores the evaluated view, shopper, version and variant. Only a matching render confirmation can enroll a shopper. The initial release is stored in the database, and the only release change offered by this Worker is an independently reviewed promotion.

- The 60% pilot splits eligible traffic evenly. Promotion keeps the same eligible shoppers and sends them to one-page checkout. Everyone else keeps control. New enrollments stop.
- Checkout must start within 24 hours of render. Payment has another 24 hours from activation. A five-minute receipt grace period allows delayed delivery. The exact end of each interval is excluded. Domain Story and SQL tests exercise the boundaries and keep the original randomization unit across identity links.
- The revision-1 buyers metric counts distinct shoppers who paid in the last 24 hours. Study credit additionally requires an eligible activated enrollment. Three distinct orders in seven days earn regulars membership. Reads exclude expired membership even with no cleanup job.
- ReviewGate records a pending proposal. A new enrollment, activation or conversion changes the evidence revision. The approval transaction checks the revision and reviewer before publishing. A conflict leaves the prior release intact.
- The optional Flagship compiler accepts the boolean maintenance switch and rejects the study. The local Worker evaluates both flags in process.

## Try the API

For an optional local Alchemy dev session, run `pnpm dev`. The stack binds one Worker and D1 on loopback. Use a fresh database for the initial pilot. The dev database persists independently of the tests.

```sh
base=http://127.0.0.1:8787
post() { curl -sS -X POST "$base$1"; echo; }
post '/checkout?shopper=s3'
# Copy the returned view into the render confirmation after showing the variant.
post '/render?shopper=s3&variant=treatment&view=VIEW'
post '/start?shopper=s3'
post '/purchase?shopper=s3&orderId=order-1'
curl -sS "$base/report"
post '/propose'
# Substitute the returned reviewId. The first request should return HTTP 409.
post '/approve?reviewer=editor&id=REVIEW_ID'
post '/approve?reviewer=peer&id=REVIEW_ID'
```

This is a local API demo. Shopper IDs, payment callbacks and reviewer identities are simulated. The treatment winner is a fixture for exercising governance. Three shoppers cannot establish statistical significance. The stack refuses non-dev deployment.
