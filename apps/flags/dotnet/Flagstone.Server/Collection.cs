namespace Flagstone.Server;

/// <summary>The release and variant actually shown. Excludes all targeting and subject data.</summary>
public sealed record RenderedFlag(string Key, string Variant, long Version);

/// <summary>Keep the same instance or supply a stable Uuid for retries. Timestamp is Unix milliseconds.</summary>
public sealed record ProductEvent(
    string Event,
    IReadOnlyDictionary<string, object?>? Properties = null,
    IReadOnlyList<RenderedFlag>? Rendered = null,
    long? Timestamp = null)
{
    public string Uuid { get; init; } = Guid.NewGuid().ToString("D");
}

public sealed record CaptureResult(
    string Uuid, bool Duplicate, string[] Enrolled, string[] Credited, string[] Warnings);

/// <summary>Legacy telemetry is ordinary event metadata, never an authoritative assignment.</summary>
public sealed record LegacyBooleanMap(string WhenTrue, string WhenFalse)
{
    public static object Observe(string key, bool? value, IReadOnlyDictionary<string, LegacyBooleanMap> mappings,
        bool isDefaulted = false)
    {
        const string source = "legacy";
        if (isDefaulted || !value.HasValue) return new { key, source, reason = "fallback", value };
        if (!mappings.TryGetValue(key, out var mapping)) return new { key, source, reason = "unmapped", value };
        var variant = value.Value ? mapping.WhenTrue : mapping.WhenFalse;
        return new { key, source, reason = "observed", value, variant };
    }
}
