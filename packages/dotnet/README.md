# Waystone.Server

A .NET 8+ NuGet package for trusted services. Keep the environment-specific server key private. Register one long-lived `FlagstoneClient` per environment in your application's dependency injection container. Dispose it when the application exits.

```csharp
using Flagstone.Server;

using var flags = new FlagstoneClient(
    "https://flags.example.com", "production",
    Environment.GetEnvironmentVariable("FLAGSTONE_KEY")!);

var context = new FlagContext("visitor-42", new Dictionary<string, object?> { ["country"] = "CA" });
var result = await flags.EvaluateAsync(context, ["search-layout", "checkout-offer"]);
var label = result.VariableValue("checkout-label", "Subscribe");
var days = result.Variable("trial-days", 0);
var decision = result.Decisions["search-layout"];

// Log exposure when this assignment reaches the participant.
if (decision.Experiment is not null && decision.Unit is not null)
{
    await flags.ExposeAsync("search-layout", context, decision);
    // Persist the experiment ID and unit with the assignment.
}
```

Send a binary conversion with `await flags.TrackAsync(experiment, "task-completed", unit)` when the action occurs. A numeric metric needs both a value and a stable ID, for example `await flags.TrackAsync(experiment, "revenue", unit, 19.99m, "order-274")`. Retrying the same event is safe. The experiment definition determines units, currency and bounds.

The SDK uses remote evaluation to keep all targeting and assignment logic in the Worker. `VariableValue`, `Variable` and `AllVariables` operate on the returned evaluation without additional requests. Pass a string, bool, numeric default or JSON object type. `Variable` explains whether the fallback was used. For an arbitrary JSON object use `JsonElement` with a default such as `JsonSerializer.SerializeToElement(new {})`. Records follow System.Text.Json rules, including required members. A numeric value that cannot fit in the requested type uses the default.

The optional `CancellationToken` propagates to HTTP calls. Non-success responses throw `HttpRequestException` with the HTTP status. Timeout and caller cancellation throw `OperationCanceledException`. HTTPS is required except on loopback. Redirects are disabled. Credentials, context, traces, decisions and raw randomization units belong on the server. To authorize the separate browser SDK, call `BrowserSessionAsync` with a trusted context, exact allowed origin and allowed flag keys. Return only the restricted token and its Unix millisecond expiry to the browser.

From the repository root, run `pnpm --filter @waystone/dotnet pack:nuget` to build locally. The equivalent .NET CLI command is `dotnet pack packages/dotnet/Flagstone.Server -c Release -o packages/dotnet/dist`. Install in your backend with `dotnet add package Waystone.Server --source /absolute/path/to/waystone/packages/dotnet/dist`.

Use `await flags.EvaluateEssentialAsync(context, keys)` for reads without sampled evaluation history. Apply a verified withdrawal with `await flags.SetConsentAsync(context.Id, false)` to suppress measurement for this distinct ID across integrated sessions. The method returns the resulting consent state. See [consent and erasure](../../docs/privacy.md).

## Product event collection

The package uses the existing `Flagstone.Server` namespace and `FlagstoneClient` type. For an event-backed experiment, record a rendered event instead of calling the manual exposure API.

```csharp
var user = new FlagContext("account-42");
await flags.IdentifyAsync(user, "verified-anonymous-id", uuid: "login-247");
var enriched = await flags.ContextAsync(user);
var evaluation = await flags.EvaluateAsync(user, ["search-layout"]);

// After the selected variant reaches the user
var item = new ProductEvent("search_displayed", Rendered: evaluation.Rendered("search-layout"))
    { Uuid = "search-impression-247" };
var receipt = await flags.CaptureAsync(user, item);
```

The SDK generates a UUID on construction. Keep the event instance or persist its UUID and payload across retries. `Rendered` omits unmatched fallbacks and preserves the evaluated release version. Supply only keys that were actually delivered. Check `Duplicate`, `Warnings`, `Enrolled` and `Credited` on the receipt. Explicit `sample: true` allows a context to be stored for rollout previews. To record a legacy boolean as ordinary event metadata, use `LegacyBooleanMap.Observe` with mappings keyed by flag and pass `isDefaulted: true` for code defaults.
