using System.Net;
using Flagstone.Server;

static void Check(bool condition, string name)
{
    if (!condition) throw new Exception($"Failed check: {name}");
}

var origin = Environment.GetEnvironmentVariable("FLAGSTONE_TEST_ORIGIN")!;
var key = Environment.GetEnvironmentVariable("FLAGSTONE_TEST_KEY")!;
using var flags = new FlagstoneClient(origin, "dotnet", key);
var visitor = new FlagContext("visitor-42",
    new Dictionary<string, object?> { ["country"] = "CA", ["staff"] = false, ["appVersion"] = "3.12.0" },
    new Dictionary<string, Group> {
        ["workspace"] = new("studio-18", new Dictionary<string, object?> { ["plan"] = "pro", ["seats"] = 24 })
    });

var release = await flags.EvaluateAsync(visitor, ["search-layout", "checkout-offer"], explain: true);
Check(release.Version == 1 && release.Decisions.Count == 2, "evaluate filtered flags");
Check((await flags.ContextAsync(visitor)).Id == visitor.Id, "materialized context");
var identity = await flags.IdentifyAsync(visitor, "device-visitor-42", uuid: "dotnet-login");
Check(identity.Uuid == "dotnet-login" && !identity.Duplicate, "verified identity");
var search = release.Decisions["search-layout"];
Check(search.Variant == "compact" && search.Trace?.Length > 0, "receive assignment and trace");
Check(search.Experiment == "search-layout-v1" && search.Unit == "visitor-42", "experiment metadata");
Check(release.VariableValue("trial-days", 0) == 7, "integer");
Check(release.VariableValue("trial-days", 0m) == 7m, "decimal");
Check(release.VariableValue("show-badge", false), "boolean");
Check(release.Variable("checkout-label", "") is { Value: "Try a week", IsDefaulted: false, Variant: "week" }, "string");
Check(release.Variable("badge-style", new Style("unset")).Value.Tone == "blue", "JSON object");
Check(release.Variable("missing", "none") is { IsDefaulted: true, Reason: "not-served" }, "missing");
Check(release.Variable("trial-days", "wrong") is { IsDefaulted: true, Reason: "type-mismatch" }, "type mismatch");
Check(release.AllVariables().Count == 4, "all variables from one decision");
Check(!await flags.ExposeAsync("checkout-offer", visitor, release.Decisions["checkout-offer"]), "skip non-experiment");
Check(!await flags.SetConsentAsync(visitor.Id, false), "withdraw consent");
var essential = await flags.EvaluateEssentialAsync(visitor, ["search-layout"]);
Check(essential.Decisions["search-layout"].Variant == search.Variant, "essential flag read");
Check(!await flags.ExposeAsync("search-layout", visitor, search), "no exposure after withdrawal");
Check(await flags.SetConsentAsync(visitor.Id, true), "verified opt-in");
Check(await flags.ExposeAsync("search-layout", visitor, search), "exposure");
Check(!await flags.ExposeAsync("search-layout", visitor, search), "duplicate exposure");
Check(await flags.TrackAsync(search.Experiment!, "task-completed", search.Unit!), "binary conversion");
Check(await flags.TrackAsync(search.Experiment!, "revenue", search.Unit!, 12.89m, "order-123"), "numeric event");
Check(!await flags.TrackAsync(search.Experiment!, "revenue", search.Unit!, 12.89m, "order-123"), "duplicate numeric event");
var other = await flags.EvaluateAsync(new FlagContext("other"), ["search-layout"]);
Check(other.Decisions["search-layout"].Experiment is null && other.Rendered("search-layout").Length == 0,
    "unmatched visitors have no exposure");
var shown = release.Rendered("checkout-offer", "checkout-offer", "missing");
Check(shown is [{ Version: 1, Variant: "week", Key: "checkout-offer" }], "rendered version and variant");
var mappings = new Dictionary<string, LegacyBooleanMap> {
    ["sharing"] = new("control", "test"), ["email"] = new("test", "control"),
};
var seen = new ProductEvent("offer_seen",
    new Dictionary<string, object?> { ["legacy_flag"] = LegacyBooleanMap.Observe("sharing", true, mappings) }, shown);
var receipt = await flags.CaptureAsync(visitor, seen);
Check(receipt.Uuid == seen.Uuid && !receipt.Duplicate, "capture");
Check((await flags.CaptureAsync(visitor, seen)).Duplicate, "idempotent capture");
var session = await flags.BrowserSessionAsync(visitor, "https://app.example", ["checkout-offer"], ttlSeconds: 90);
Check(session.Token.StartsWith("fb1.") && session.ExpiresAt > DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
    "browser session");

using var wrongEnvironment = new FlagstoneClient(origin, "wrong", key);
try
{
    await wrongEnvironment.EvaluateAsync(visitor);
    throw new Exception("A key must be scoped to one environment");
}
catch (HttpRequestException error) when (error.StatusCode == HttpStatusCode.Unauthorized) { }
try
{
    using var insecure = new FlagstoneClient("http://example.org/", "prod", key);
    throw new Exception("Remote plaintext origin accepted");
}
catch (ArgumentException) { }
try
{
    await flags.EvaluateAsync(visitor, cancellationToken: new CancellationToken(true));
    throw new Exception("Cancelled request succeeded");
}
catch (OperationCanceledException) { }

Console.WriteLine(".NET server SDK passed against the local Worker and D1.");
internal record Style(string Tone);
