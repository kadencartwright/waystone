using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Flagstone.Server;

/// <summary>Reuse a client for the lifetime of each trusted backend and environment.</summary>
public sealed class FlagstoneClient : IDisposable
{
    internal static readonly JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    private readonly HttpClient http;

    public FlagstoneClient(string origin, string environment, string serverKey, TimeSpan? timeout = null)
    {
        if (!Uri.TryCreate(origin, UriKind.Absolute, out var url) || url.UserInfo.Length > 0 ||
            (url.Scheme != Uri.UriSchemeHttps && !(url.Scheme == Uri.UriSchemeHttp && url.IsLoopback)))
            throw new ArgumentException("Use HTTPS outside local development.", nameof(origin));
        if (!Regex.IsMatch(environment, @"\A[a-z][a-z0-9-]{0,47}\z"))
            throw new ArgumentException("Invalid environment.", nameof(environment));
        if (!serverKey.StartsWith("fs_", StringComparison.Ordinal))
            throw new ArgumentException("Expected a server SDK key.", nameof(serverKey));

        http = new HttpClient(new SocketsHttpHandler
        {
            AllowAutoRedirect = false,
            UseCookies = false,
            PooledConnectionLifetime = TimeSpan.FromMinutes(5)
        })
        {
            BaseAddress = new Uri(url, $"/v1/{environment}/"),
            Timeout = timeout ?? TimeSpan.FromSeconds(3),
            MaxResponseContentBufferSize = 16 * 1024 * 1024
        };
        http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", serverKey);
    }

    public Task<Evaluation> EvaluateAsync(
        FlagContext context, string[]? keys = null, bool explain = false, bool fresh = false,
        CancellationToken cancellationToken = default) =>
        PostAsync<Evaluation>("evaluate", new { context, keys, explain, fresh }, cancellationToken);

    /// <summary>Read flags without sampled history, even if the project has enabled it.</summary>
    public Task<Evaluation> EvaluateEssentialAsync(
        FlagContext context, string[]? keys = null, CancellationToken cancellationToken = default) =>
        PostAsync<Evaluation>("evaluate", new { context, keys, allowEvents = false }, cancellationToken);

    private sealed record ConsentResponse(bool? AllowEvents);

    /// <summary>Apply a verified consent change to this distinct ID across integrated sessions.</summary>
    public async Task<bool> SetConsentAsync(string id, bool allowEvents, CancellationToken cancellationToken = default)
    {
        var receipt = await PostAsync<ConsentResponse>("consent", new { id, allowEvents }, cancellationToken)
            .ConfigureAwait(false);
        if (receipt.AllowEvents != allowEvents) throw new JsonException("Invalid consent response.");
        return allowEvents;
    }

    private sealed record ContextResponse(FlagContext Context);

    public async Task<FlagContext> ContextAsync(FlagContext context, CancellationToken cancellationToken = default)
    {
        var enriched = await PostAsync<ContextResponse>("context", new { context }, cancellationToken)
            .ConfigureAwait(false);
        if (enriched.Context?.Id != context.Id) throw new JsonException("Mismatched subject in context response.");
        return enriched.Context;
    }

    /// <summary>Submit one event. Only opt into preview sampling with explicit permission.</summary>
    public async Task<CaptureResult> CaptureAsync(FlagContext context, ProductEvent item, bool sample = false,
        CancellationToken cancellationToken = default)
    {
        var receipt = await PostAsync<CaptureResult>("capture",
            new { context, item.Uuid, item.Event, item.Properties, item.Timestamp, item.Rendered, sample },
            cancellationToken).ConfigureAwait(false);
        if (receipt.Uuid != item.Uuid || receipt.Enrolled is null || receipt.Credited is null || receipt.Warnings is null)
            throw new JsonException("Invalid capture receipt.");
        return receipt;
    }

    /// <summary>Bind a verified account to an anonymous identity authorized by your backend.</summary>
    public Task<CaptureResult> IdentifyAsync(FlagContext context, string? anonymousId = null,
        IReadOnlyDictionary<string, object?>? set = null, IReadOnlyDictionary<string, object?>? setOnce = null,
        string? uuid = null, CancellationToken cancellationToken = default)
    {
        var properties = new Dictionary<string, object?>();
        if (anonymousId is not null) properties.Add("$anon_distinct_id", anonymousId);
        if (set is not null) properties.Add("$set", set);
        if (setOnce is not null) properties.Add("$set_once", setOnce);
        var item = new ProductEvent("$identify", properties);
        return CaptureAsync(context, uuid is null ? item : item with { Uuid = uuid }, cancellationToken: cancellationToken);
    }

    /// <summary>Mint restricted browser credentials from a server-verified context.</summary>
    public Task<BrowserSession> BrowserSessionAsync(
        FlagContext context, string origin, string[] keys, int? ttlSeconds = null,
        bool allowEvents = false, CancellationToken cancellationToken = default) =>
        PostAsync<BrowserSession>("sessiontoken",
            new { context, origin, keys, ttlSeconds, allowEvents }, cancellationToken);

    /// <summary>Record the actual delivered assignment once, including control.</summary>
    public async Task<bool> ExposeAsync(
        string key, FlagContext context, Decision decision, CancellationToken cancellationToken = default)
    {
        if (decision.Experiment is null) return false;
        var result = await PostAsync<Receipt>("exposures",
            new { key, context, decision.Experiment, decision.Variant }, cancellationToken).ConfigureAwait(false);
        return result.Recorded;
    }

    /// <summary>Send a binary event, or a numeric event with both a value and a stable event ID.</summary>
    public async Task<bool> TrackAsync(
        string experiment, string metric, string unit, decimal? value = null,
        string? eventId = null, CancellationToken cancellationToken = default)
    {
        var result = await PostAsync<Receipt>("events",
            new { experiment, metric, unit, value, eventId }, cancellationToken).ConfigureAwait(false);
        return result.Recorded;
    }

    private sealed record Receipt(bool Recorded);

    private async Task<T> PostAsync<T>(string path, object body, CancellationToken cancellationToken)
    {
        using var response = await http.PostAsJsonAsync(path, body, Json, cancellationToken).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
        {
            string? message = null;
            try
            {
                using var data = await response.Content.ReadFromJsonAsync<JsonDocument>(Json, cancellationToken)
                    .ConfigureAwait(false);
                if (data is not null && data.RootElement.ValueKind == JsonValueKind.Object &&
                    data.RootElement.TryGetProperty("error", out var error) && error.ValueKind == JsonValueKind.String)
                    message = error.GetString();
            }
            catch (JsonException) { /* A proxy may return a non-JSON error. Preserve the status. */ }
            throw new HttpRequestException(message ?? "Flagstone request failed.", null, response.StatusCode);
        }
        return await response.Content.ReadFromJsonAsync<T>(Json, cancellationToken).ConfigureAwait(false)
            ?? throw new JsonException("Empty Flagstone response.");
    }

    public void Dispose() => http.Dispose();
}
