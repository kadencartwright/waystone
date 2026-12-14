using System.Text.Json;

namespace Flagstone.Server;

public sealed record FlagContext(
    string Id,
    IReadOnlyDictionary<string, object?>? Attributes = null,
    IReadOnlyDictionary<string, Group>? Groups = null);

public sealed record Group(string Id, IReadOnlyDictionary<string, object?>? Attributes = null);

public sealed record BrowserSession(string Token, long ExpiresAt);

public sealed record Decision(
    string Variant,
    JsonElement Value,
    string Reason,
    string? VariantName = null,
    string? Rule = null,
    string[]? VariableKeys = null,
    string? Experiment = null,
    string? Unit = null,
    string[]? Trace = null);

public sealed record VariableResult<T>(
    string Key, T Value, bool IsDefaulted, string Reason,
    string? FlagKey = null, string? Variant = null, string? Rule = null);

/// <summary>All assigned values from a single remote evaluation. Reading a variable does no I/O.</summary>
public sealed record Evaluation(long Version, IReadOnlyDictionary<string, Decision> Decisions)
{
    /// <summary>Pass only keys actually displayed. Raw fallbacks are never included.</summary>
    public RenderedFlag[] Rendered(params string[] keys) =>
        keys.Distinct(StringComparer.Ordinal)
            .Where(key => Decisions.TryGetValue(key, out var decision) && !string.IsNullOrEmpty(decision.Rule))
            .Select(key => new RenderedFlag(key, Decisions[key].Variant, Version))
            .ToArray();

    public T VariableValue<T>(string key, T fallback) => Variable(key, fallback).Value;

    public VariableResult<T> Variable<T>(string key, T fallback)
    {
        foreach (var (flag, decision) in Decisions)
        {
            if (decision.Rule is null || decision.VariableKeys is null ||
                !decision.VariableKeys.Contains(key, StringComparer.Ordinal)) continue;
            var value = decision.Value.GetProperty(key);
            if (TryRead<T>(value, out var result))
                return new(key, result, false, "assigned", flag, decision.Variant, decision.Rule);
            return new(key, fallback, true, "type-mismatch", flag, decision.Variant, decision.Rule);
        }
        return new(key, fallback, true, "not-served");
    }

    public IReadOnlyDictionary<string, JsonElement> AllVariables()
    {
        var result = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        foreach (var decision in Decisions.Values)
        {
            if (decision.Rule is null || decision.VariableKeys is null) continue;
            foreach (var key in decision.VariableKeys)
                result.Add(key, decision.Value.GetProperty(key));
        }
        return result;
    }

    private static bool TryRead<T>(JsonElement value, out T result)
    {
        result = default!;
        var target = Nullable.GetUnderlyingType(typeof(T)) ?? typeof(T);
        // Keep top-level types strict, including JSON strings that look like numbers.
        var expected = value.ValueKind switch
        {
            JsonValueKind.True or JsonValueKind.False => target == typeof(bool),
            JsonValueKind.String => target == typeof(string),
            JsonValueKind.Number => !target.IsEnum && Type.GetTypeCode(target) is >= TypeCode.SByte and <= TypeCode.Decimal,
            JsonValueKind.Object => Type.GetTypeCode(target) == TypeCode.Object,
            _ => false,
        };
        if (!expected) return false;
        try
        {
            var parsed = value.Deserialize<T>(FlagstoneClient.Json);
            if (parsed is null || parsed is float f && !float.IsFinite(f) ||
                parsed is double d && !double.IsFinite(d)) return false;
            result = parsed;
            return true;
        }
        catch (Exception error) when (error is JsonException or NotSupportedException)
        {
            return false;
        }
    }
}
