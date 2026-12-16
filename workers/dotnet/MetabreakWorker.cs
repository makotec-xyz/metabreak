using System.Globalization;
using System.Net.Sockets;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace Metabreak;

/// <summary>
/// Pure-C# Metabreak Adapter interface (zero UnityEngine dependency).
/// Implement this around your deterministic game rules DLL to run Metabreak Check,
/// Hunt, Replay, and Differential Parity at native .NET speed.
/// </summary>
public interface IMetabreakAdapter
{
    string Name { get; }
    int Players { get; }
    string? Randomness { get; } // "deterministic" | "seeded" | "tape_driven" | null
    bool HasActionKey { get; }
    bool HasCanonicalState { get; }
    bool HasCycleKey { get; }
    IReadOnlyList<string>? ActionCatalog { get; }

    object Reset(long seed);
    int? Actor(object state);
    IReadOnlyList<object> Legal(object state);
    string ActionKey(object state, object action);
    object? Step(object state, object action);
    Outcome? Outcome(object state);
    object CanonicalState(object state);
    string CycleKey(object state);
    string Fingerprint(object state);
}

public sealed record Outcome(double[] Scores, int[]? Winners = null);

public sealed record ExactDecision(int Actor, string Key);

/// <summary>
/// Exact Golden-Vector Mulberry32 PRNG matching src/rng.ts bit-for-bit.
/// </summary>
public sealed class SeededRng
{
    private uint _state;

    public SeededRng(uint seed) => _state = seed;

    public static uint MixSeed(uint seed, uint salt)
    {
        uint h = unchecked((seed ^ 0x9E3779B9u) * 0x85EBCA6Bu);
        h = unchecked((h ^ salt) * 0xC2B2AE35u);
        return h ^ (h >> 16);
    }

    public uint NextWord()
    {
        _state = unchecked(_state + 0x6D2B79F5u);
        uint t = unchecked((_state ^ (_state >> 15)) * (1u | _state));
        t = unchecked(t + unchecked((t ^ (t >> 7)) * (61u | t))) ^ t;
        return t ^ (t >> 14);
    }

    /// <summary>When max &lt;= 1, returns 0 WITHOUT advancing RNG state.</summary>
    public int Int(int max)
    {
        if (max <= 1) return 0;
        ulong prod = (ulong)NextWord() * (ulong)max;
        return (int)(prod >> 32);
    }
}

/// <summary>
/// Fail-closed recursively Unicode-code-point-sorted canonical JSON matching
/// src/canonical.ts and workers/python/metabreak_worker.py bit-for-bit.
/// </summary>
public static class CanonicalJson
{
    private static readonly Regex SciRegex = new(@"^([^eE]+)[eE]([+-])0*(\d+)$", RegexOptions.Compiled);
    // P1-1 fix: emit literal UTF-8 and '<' matching TS JSON.stringify and Python ensure_ascii=False!
    private static readonly JsonSerializerOptions StringJsonOpts = new()
    {
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    public static int CompareCodePoints(string a, string b)
    {
        var ea = a.EnumerateRunes();
        var eb = b.EnumerateRunes();
        while (true)
        {
            bool ha = ea.MoveNext();
            bool hb = eb.MoveNext();
            if (!ha && !hb) return 0;
            if (!ha) return -1;
            if (!hb) return 1;
            int cmp = ea.Current.Value.CompareTo(eb.Current.Value);
            if (cmp != 0) return cmp;
        }
    }

    public static string FormatJsFloat(double value)
    {
        if (!double.IsFinite(value))
            throw new InvalidOperationException($"Unsupported non-finite double in canonical JSON: {value}");
        if (value == 0.0) return "0";
        double absV = Math.Abs(value);
        if (Math.Truncate(value) == value && absV <= 9007199254740991.0)
            return ((long)value).ToString(CultureInfo.InvariantCulture);

        string roundTrip = value.ToString("G17", CultureInfo.InvariantCulture);
        // .NET G17 can emit 17 digits when G15/shortest is shorter; use shortest round-trip ("R" in .NET 8 is Grisu3/Dragonbox!)
        string shortest = value.ToString("R", CultureInfo.InvariantCulture);
        if (absV >= 1e-6 && absV < 1e21)
        {
            if (decimal.TryParse(shortest, NumberStyles.Float, CultureInfo.InvariantCulture, out decimal dec))
            {
                string fixedStr = dec.ToString("0.#############################", CultureInfo.InvariantCulture);
                return fixedStr == "-0" ? "0" : fixedStr;
            }
            // Fallback for 1e18..1e20 if needed
            var mFixed = SciRegex.Match(shortest);
            if (mFixed.Success)
            {
                string mantissa = mFixed.Groups[1].Value;
                bool neg = mantissa.StartsWith('-');
                if (neg) mantissa = mantissa[1..];
                int exp = int.Parse(mFixed.Groups[3].Value, CultureInfo.InvariantCulture);
                if (mFixed.Groups[2].Value == "-") exp = -exp;
                int dotIdx = mantissa.IndexOf('.');
                string digits = dotIdx >= 0 ? mantissa.Remove(dotIdx, 1) : mantissa;
                int intDigits = (dotIdx >= 0 ? dotIdx : digits.Length) + exp;
                string expanded = intDigits >= digits.Length
                    ? digits + new string('0', intDigits - digits.Length)
                    : digits[..intDigits] + "." + digits[intDigits..];
                return (neg ? "-" : "") + expanded;
            }
        }

        var m = SciRegex.Match(shortest);
        if (m.Success)
        {
            string mantissa = m.Groups[1].Value;
            if (mantissa.Contains('.')) mantissa = mantissa.TrimEnd('0').TrimEnd('.');
            return $"{mantissa}e{m.Groups[2].Value}{m.Groups[3].Value}";
        }
        return shortest;
    }

    public static string Serialize(object? value) =>
        SerializeCore(value, new HashSet<object>(ReferenceEqualityComparer.Instance));

    private static string SerializeCore(object? value, HashSet<object> seen)
    {
        if (value is null) return "null";
        if (value is bool b) return b ? "true" : "false";
        if (value is string s) return JsonSerializer.Serialize(s, StringJsonOpts);
        if (value is int i) return i.ToString(CultureInfo.InvariantCulture);
        if (value is long l) return l.ToString(CultureInfo.InvariantCulture);
        if (value is double d) return FormatJsFloat(d);
        if (value is float f) return FormatJsFloat(f);
        if (value is System.Collections.IDictionary dict)
        {
            if (!seen.Add(dict))
                throw new InvalidOperationException("Circular reference detected in canonical JSON.");
            try
            {
                var keys = new List<string>();
                foreach (var k in dict.Keys)
                {
                    if (k is not string ks)
                        throw new InvalidOperationException("Canonical JSON dictionary keys must be strings.");
                    keys.Add(ks);
                }
                keys.Sort(CompareCodePoints);
                var sb = new StringBuilder("{");
                for (int idx = 0; idx < keys.Count; idx++)
                {
                    if (idx > 0) sb.Append(',');
                    sb.Append(JsonSerializer.Serialize(keys[idx], StringJsonOpts));
                    sb.Append(':');
                    sb.Append(SerializeCore(dict[keys[idx]], seen));
                }
                sb.Append('}');
                return sb.ToString();
            }
            finally
            {
                seen.Remove(dict);
            }
        }
        if (value is System.Collections.IEnumerable enumerable)
        {
            if (!seen.Add(enumerable))
                throw new InvalidOperationException("Circular reference detected in canonical JSON.");
            try
            {
                var sb = new StringBuilder("[");
                bool first = true;
                foreach (var item in enumerable)
                {
                    if (!first) sb.Append(',');
                    first = false;
                    sb.Append(SerializeCore(item, seen));
                }
                sb.Append(']');
                return sb.ToString();
            }
            finally
            {
                seen.Remove(enumerable);
            }
        }
        throw new InvalidOperationException($"Unsupported type in canonical JSON: {value.GetType().Name}");
    }
}

public sealed class DuplicateActionKeyException : Exception
{
    public DuplicateActionKeyException(string key)
        : base($"Duplicate action key \"{key}\" in legal() actions.") { }
}

public static class MetabreakWorkerRunner
{
    private const string ProtocolVersion = "1";
    private const int MaxLineBytes = 8 * 1024 * 1024;

    private static readonly Regex VolatileKeyVal = new(@"\b(step|seed|turn|actor)=\d+", RegexOptions.IgnoreCase | RegexOptions.Compiled);
    private static readonly Regex VolatileAt = new(@"\b(at step|seed|turn)\s+\d+", RegexOptions.IgnoreCase | RegexOptions.Compiled);
    private static readonly Regex VolatileReset = new(@"reset\(\d+\)", RegexOptions.Compiled);

    private static string BuildSignature(string kind, string phase, string msg)
    {
        string norm = VolatileKeyVal.Replace(msg, "$1=#");
        norm = VolatileAt.Replace(norm, "$1 #");
        norm = VolatileReset.Replace(norm, "reset(#)");
        if (norm.Length > 140) norm = norm[..140];
        return $"{kind}|{phase}|{norm}";
    }

    private static string? ValidateOutcome(Outcome? outcome, int players)
    {
        if (outcome is null) return "Terminal state (actor === null) returned null/invalid outcome.";
        if (outcome.Scores is null || outcome.Scores.Length != players)
            return $"Outcome scores must have length {players}.";
        for (int i = 0; i < players; i++)
        {
            if (!double.IsFinite(outcome.Scores[i]))
                return $"Outcome scores[{i}] is not finite.";
        }
        if (outcome.Winners is not null)
        {
            var seen = new HashSet<int>();
            foreach (int w in outcome.Winners)
            {
                if (w < 0 || w >= players) return $"Outcome winner index out of bounds: {w}.";
                if (!seen.Add(w)) return $"Outcome winners contains duplicate seat index {w}.";
            }
        }
        return null;
    }

    private static int[] DeriveWinners(Outcome outcome, int players)
    {
        if (outcome.Winners is not null) return (int[])outcome.Winners.Clone();
        if (players == 1) return outcome.Scores[0] > 0 ? new[] { 0 } : Array.Empty<int>();
        double best = double.NegativeInfinity;
        foreach (double s in outcome.Scores) if (s > best) best = s;
        var list = new List<int>();
        for (int i = 0; i < players; i++) if (outcome.Scores[i] == best) list.Add(i);
        return list.ToArray();
    }

    private static string[] ResolveActionKeys(IMetabreakAdapter adapter, object state, IReadOnlyList<object> legal)
    {
        var keys = new string[legal.Count];
        var seen = new HashSet<string>(StringComparer.Ordinal);
        for (int i = 0; i < legal.Count; i++)
        {
            string k = adapter.HasActionKey ? adapter.ActionKey(state, legal[i]) : CanonicalJson.Serialize(legal[i]);
            if (string.IsNullOrEmpty(k))
                throw new InvalidOperationException($"Action at index {i} produced empty action key.");
            if (!seen.Add(k))
                throw new DuplicateActionKeyException(k);
            keys[i] = k;
        }
        return keys;
    }

    private static Dictionary<string, object?> RunCanonicalEpisode(IMetabreakAdapter adapter, JsonElement req)
    {
        string reqId = req.GetProperty("request_id").GetString()!;
        long seed = req.GetProperty("seed").GetInt64();
        int maxSteps = req.GetProperty("max_steps").GetInt32();
        string policyMode = req.GetProperty("policy_mode").GetString()!;
        string evLevel = req.GetProperty("evidence_level").GetString()!;
        bool detectCycles = req.TryGetProperty("detect_cycles", out var dcProp) && dcProp.ValueKind == JsonValueKind.True;
        bool collectCounts = req.TryGetProperty("collect_action_counts", out var ccProp) && ccProp.ValueKind == JsonValueKind.True;

        bool needDecisions = evLevel != "summary" || detectCycles;
        bool needTranscript = evLevel == "transcript" || evLevel == "canonical_debug";
        bool needCanonical = needTranscript;

        uint rngSeed = req.TryGetProperty("rng_seed", out var rsProp) && rsProp.ValueKind == JsonValueKind.Number
            ? (uint)rsProp.GetInt64()
            : SeededRng.MixSeed(unchecked((uint)seed), 0x9E3779B9u);
        uint oppRngSeed = req.TryGetProperty("opp_rng_seed", out var osProp) && osProp.ValueKind == JsonValueKind.Number
            ? (uint)osProp.GetInt64()
            : SeededRng.MixSeed(unchecked((uint)seed), 0x517CC1B7u);

        var rng = new SeededRng(rngSeed);
        var oppRng = new SeededRng(oppRngSeed);
        string huntMode = req.TryGetProperty("hunt_mode", out var hmProp) && hmProp.ValueKind == JsonValueKind.String
            ? hmProp.GetString()!
            : (adapter.Players == 1 ? "solo" : "vs_random");

        var reqDecisions = new List<ExactDecision>();
        if (req.TryGetProperty("decisions", out var decProp) && decProp.ValueKind == JsonValueKind.Array)
        {
            foreach (var d in decProp.EnumerateArray())
            {
                if (d.ValueKind != JsonValueKind.Object ||
                    !d.TryGetProperty("actor", out var aEl) || aEl.ValueKind != JsonValueKind.Number || !aEl.TryGetInt32(out int aVal) ||
                    !d.TryGetProperty("key", out var kEl) || kEl.ValueKind != JsonValueKind.String)
                {
                    reqDecisions.Add(new ExactDecision(-1, ""));
                }
                else
                {
                    reqDecisions.Add(new ExactDecision(aVal, kEl.GetString() ?? ""));
                }
            }
        }

        var reqGenome = new List<int>();
        if (req.TryGetProperty("genome", out var genProp) && genProp.ValueKind == JsonValueKind.Array)
        {
            foreach (var g in genProp.EnumerateArray())
                reqGenome.Add(g.GetInt32());
        }

        var decisions = new List<Dictionary<string, object>>();
        var controlledGenome = new List<int>();
        var transcript = new List<Dictionary<string, object?>>();
        var offeredCounts = collectCounts ? new Dictionary<string, int>(StringComparer.Ordinal) : null;
        var selectedCounts = collectCounts ? new Dictionary<string, int>(StringComparer.Ordinal) : null;

        Dictionary<string, object?> Fail(string kind, string phase, string message, int step, string? initC = null, string? lastC = null) =>
            new()
            {
                ["request_id"] = reqId,
                ["seed"] = seed,
                ["status"] = "failure",
                ["steps"] = step,
                ["outcome"] = null,
                ["winners"] = Array.Empty<int>(),
                ["controlled_genome"] = policyMode == "genome" ? controlledGenome : null,
                ["decisions"] = needDecisions ? decisions : null,
                ["failure"] = new Dictionary<string, object>
                {
                    ["kind"] = kind,
                    ["signature"] = BuildSignature(kind, phase, message),
                    ["message"] = message,
                    ["step"] = step,
                },
                ["initial_canonical_state"] = initC,
                ["final_canonical_state"] = lastC,
                ["transcript"] = needTranscript ? transcript : null,
                ["offered_counts"] = offeredCounts,
                ["selected_counts"] = selectedCounts,
            };

        object state;
        try { state = adapter.Reset(seed); }
        catch (Exception ex) { return Fail("exception", "reset", $"reset({seed}) threw: {ex.Message}", 0); }

        string? initCanon = null;
        string? lastCanon = null;
        var seenCycles = new Dictionary<string, int>(StringComparer.Ordinal);
        Dictionary<string, object?>? firstCycle = null;

        string GetCanon(object s) => adapter.HasCanonicalState
            ? CanonicalJson.Serialize(adapter.CanonicalState(s))
            : CanonicalJson.Serialize(adapter.Fingerprint(s));

        string GetCycle(object s) => adapter.HasCycleKey ? adapter.CycleKey(s) : adapter.Fingerprint(s);

        try
        {
            if (needCanonical)
            {
                initCanon = GetCanon(state);
                lastCanon = initCanon;
            }
            if (detectCycles) seenCycles[GetCycle(state)] = 0;
        }
        catch (Exception ex)
        {
            return Fail("exception", "initial_state", $"Initial state serialization threw: {ex.Message}", 0);
        }

        Dictionary<string, object?> FinalizeTerminal(int steps)
        {
            Outcome? outVal;
            try { outVal = adapter.Outcome(state); }
            catch (Exception ex) { return Fail("exception", "outcome", $"outcome() threw at step {steps}: {ex.Message}", steps, initCanon, lastCanon); }

            string? errMsg = ValidateOutcome(outVal, adapter.Players);
            if (errMsg is not null || outVal is null)
                return Fail("invalid_outcome", "outcome", errMsg ?? "Invalid terminal outcome.", steps, initCanon, lastCanon);

            if (needTranscript)
                transcript.Add(new Dictionary<string, object?> { ["step"] = steps, ["actor"] = null, ["canonical_state"] = lastCanon });

            var outDict = new Dictionary<string, object?> { ["scores"] = outVal.Scores };
            if (outVal.Winners is not null) outDict["winners"] = outVal.Winners;

            return new Dictionary<string, object?>
            {
                ["request_id"] = reqId,
                ["seed"] = seed,
                ["status"] = "terminal",
                ["steps"] = steps,
                ["outcome"] = outDict,
                ["winners"] = DeriveWinners(outVal, adapter.Players),
                ["controlled_genome"] = policyMode == "genome" ? controlledGenome : null,
                ["decisions"] = needDecisions ? decisions : null,
                ["cycle"] = firstCycle,
                ["initial_canonical_state"] = initCanon,
                ["final_canonical_state"] = lastCanon,
                ["transcript"] = needTranscript ? transcript : null,
                ["offered_counts"] = offeredCounts,
                ["selected_counts"] = selectedCounts,
            };
        }

        int stepsExecuted = 0;
        int controlledCursor = 0;

        for (int step = 0; step < maxSteps; step++)
        {
            int? active;
            try { active = adapter.Actor(state); }
            catch (Exception ex) { return Fail("exception", "actor", $"actor() threw at step {step}: {ex.Message}", step, initCanon, lastCanon); }

            if (active is null) return FinalizeTerminal(step);
            if (active.Value < 0 || active.Value >= adapter.Players)
                return Fail("invalid_actor", "actor", $"actor() returned invalid seat {active.Value} at step {step}.", step, initCanon, lastCanon);

            IReadOnlyList<object> legal;
            try { legal = adapter.Legal(state); }
            catch (Exception ex) { return Fail("exception", "legal", $"legal() threw at step {step}: {ex.Message}", step, initCanon, lastCanon); }

            if (legal.Count == 0)
                return Fail("empty_legal_non_terminal", "legal", $"legal() returned empty array at step {step} while actor={active.Value} (non-terminal).", step, initCanon, lastCanon);

            string[] legalKeys;
            try { legalKeys = ResolveActionKeys(adapter, state, legal); }
            catch (DuplicateActionKeyException ex) { return Fail("duplicate_action_key", "actionKey", ex.Message, step, initCanon, lastCanon); }
            catch (Exception ex) { return Fail("exception", "actionKey", ex.Message, step, initCanon, lastCanon); }

            if (offeredCounts is not null)
                foreach (string k in legalKeys) offeredCounts[k] = offeredCounts.GetValueOrDefault(k) + 1;

            if (policyMode == "exact_decisions" && step >= reqDecisions.Count) break;

            int chosenIdx;
            if (policyMode == "exact_decisions")
            {
                var dec = reqDecisions[step];
                if (dec.Actor < 0 || dec.Actor >= adapter.Players || string.IsNullOrEmpty(dec.Key))
                    return Fail("exception", "exact_decision", $"Malformed ExactTrace decision at step {step}.", step, initCanon, lastCanon);
                if (dec.Actor != active.Value)
                {
                    return new Dictionary<string, object?>
                    {
                        ["request_id"] = reqId,
                        ["seed"] = seed,
                        ["status"] = "incomplete",
                        ["steps"] = step,
                        ["outcome"] = null,
                        ["winners"] = Array.Empty<int>(),
                        ["decisions"] = needDecisions ? decisions : null,
                        ["initial_canonical_state"] = initCanon,
                        ["final_canonical_state"] = lastCanon,
                        ["transcript"] = needTranscript ? transcript : null,
                        ["failure"] = new Dictionary<string, object>
                        {
                            ["kind"] = "invalid_actor",
                            ["signature"] = "exact_actor_mismatch|step",
                            ["message"] = $"ExactTrace actor mismatch at step {step}: expected {dec.Actor}, got {active.Value}.",
                            ["step"] = step,
                        },
                    };
                }
                int matchIdx = -1, matchCount = 0;
                for (int i = 0; i < legalKeys.Length; i++)
                {
                    if (legalKeys[i] == dec.Key) { matchIdx = i; matchCount++; }
                }
                if (matchCount != 1)
                {
                    return new Dictionary<string, object?>
                    {
                        ["request_id"] = reqId,
                        ["seed"] = seed,
                        ["status"] = "incomplete",
                        ["steps"] = step,
                        ["outcome"] = null,
                        ["winners"] = Array.Empty<int>(),
                        ["decisions"] = needDecisions ? decisions : null,
                        ["initial_canonical_state"] = initCanon,
                        ["final_canonical_state"] = lastCanon,
                        ["transcript"] = needTranscript ? transcript : null,
                        ["failure"] = new Dictionary<string, object>
                        {
                            ["kind"] = "exception",
                            ["signature"] = "exact_key_illegal|step",
                            ["message"] = $"ExactTrace action key \"{dec.Key}\" is not uniquely legal at step {step}.",
                            ["step"] = step,
                        },
                    };
                }
                chosenIdx = matchIdx;
            }
            else if (policyMode == "genome")
            {
                bool isCtrl = huntMode == "solo" || huntMode == "cooperative_bound" || active.Value == 0;
                if (isCtrl)
                {
                    chosenIdx = controlledCursor < reqGenome.Count
                        ? Math.Abs(reqGenome[controlledCursor]) % legal.Count
                        : rng.Int(legal.Count);
                    controlledGenome.Add(chosenIdx);
                    controlledCursor++;
                }
                else
                {
                    chosenIdx = oppRng.Int(legal.Count);
                }
            }
            else
            {
                chosenIdx = rng.Int(legal.Count);
            }

            string chosenKey = legalKeys[chosenIdx];
            if (selectedCounts is not null)
                selectedCounts[chosenKey] = selectedCounts.GetValueOrDefault(chosenKey) + 1;

            if (needTranscript)
            {
                var ev = new Dictionary<string, object?>
                {
                    ["step"] = step,
                    ["actor"] = active.Value,
                    ["canonical_state"] = lastCanon,
                    ["chosen_key"] = chosenKey,
                };
                if (evLevel == "canonical_debug")
                {
                    var sortedKeys = (string[])legalKeys.Clone();
                    Array.Sort(sortedKeys, CanonicalJson.CompareCodePoints);
                    ev["sorted_legal_keys"] = sortedKeys;
                }
                if (detectCycles)
                {
                    try { ev["cycle_key"] = GetCycle(state); }
                    catch (Exception ex) { return Fail("exception", "cycleKey", $"cycleKey() threw at step {step}: {ex.Message}", step, initCanon, lastCanon); }
                }
                transcript.Add(ev);
            }

            if (needDecisions)
                decisions.Add(new Dictionary<string, object> { ["actor"] = active.Value, ["key"] = chosenKey });

            try
            {
                object? nxt = adapter.Step(state, legal[chosenIdx]);
                if (nxt is not null) state = nxt;
            }
            catch (Exception ex)
            {
                return Fail("exception", "step", $"step() threw at step {step}: {ex.Message}", step + 1, initCanon, lastCanon);
            }

            stepsExecuted = step + 1;
            try
            {
                if (needCanonical) lastCanon = GetCanon(state);
                if (detectCycles && firstCycle is null)
                {
                    string ck = GetCycle(state);
                    if (seenCycles.TryGetValue(ck, out int prevStep))
                    {
                        firstCycle = new Dictionary<string, object?>
                        {
                            ["cycle_key"] = ck,
                            ["start_step"] = prevStep,
                            ["end_step"] = stepsExecuted,
                            ["decisions"] = new List<Dictionary<string, object>>(decisions),
                        };
                    }
                    else seenCycles[ck] = stepsExecuted;
                }
            }
            catch (Exception ex)
            {
                return Fail("exception", "post_step_state", $"Post-step state error: {ex.Message}", stepsExecuted, initCanon, lastCanon);
            }
        }

        // Post-loop check
        int? finalActor;
        try { finalActor = adapter.Actor(state); }
        catch (Exception ex) { return Fail("exception", "actor", $"actor() threw at step {stepsExecuted}: {ex.Message}", stepsExecuted, initCanon, lastCanon); }

        if (finalActor is null) return FinalizeTerminal(stepsExecuted);
        if (finalActor.Value < 0 || finalActor.Value >= adapter.Players)
            return Fail("invalid_actor", "actor", $"actor() returned invalid seat {finalActor.Value} at step {stepsExecuted}.", stepsExecuted, initCanon, lastCanon);

        try
        {
            var finalLegal = adapter.Legal(state);
            if (finalLegal.Count == 0)
                return Fail("empty_legal_non_terminal", "legal", $"legal() returned empty array at step {stepsExecuted} while actor={finalActor.Value} (non-terminal).", stepsExecuted, initCanon, lastCanon);
            var finalKeys = ResolveActionKeys(adapter, state, finalLegal);
            if (needTranscript)
            {
                var evEnd = new Dictionary<string, object?>
                {
                    ["step"] = stepsExecuted,
                    ["actor"] = finalActor.Value,
                    ["canonical_state"] = lastCanon,
                };
                if (evLevel == "canonical_debug")
                {
                    var sortedKeys = (string[])finalKeys.Clone();
                    Array.Sort(sortedKeys, CanonicalJson.CompareCodePoints);
                    evEnd["sorted_legal_keys"] = sortedKeys;
                }
                transcript.Add(evEnd);
            }
        }
        catch (DuplicateActionKeyException ex) { return Fail("duplicate_action_key", "actionKey", ex.Message, stepsExecuted, initCanon, lastCanon); }
        catch (Exception ex) { return Fail("exception", "actionKey", ex.Message, stepsExecuted, initCanon, lastCanon); }

        if (stepsExecuted >= maxSteps)
        {
            return new Dictionary<string, object?>
            {
                ["request_id"] = reqId,
                ["seed"] = seed,
                ["status"] = "failure",
                ["steps"] = stepsExecuted,
                ["outcome"] = null,
                ["winners"] = Array.Empty<int>(),
                ["controlled_genome"] = policyMode == "genome" ? controlledGenome : null,
                ["decisions"] = needDecisions ? decisions : null,
                ["failure"] = new Dictionary<string, object>
                {
                    ["kind"] = "stall_limit",
                    ["signature"] = "stall_limit|max_steps|#",
                    ["message"] = $"Game exceeded max_steps={maxSteps} without reaching terminal state.",
                    ["step"] = stepsExecuted,
                },
                ["cycle"] = firstCycle,
                ["initial_canonical_state"] = initCanon,
                ["final_canonical_state"] = lastCanon,
                ["transcript"] = needTranscript ? transcript : null,
                ["offered_counts"] = offeredCounts,
                ["selected_counts"] = selectedCounts,
            };
        }

        return new Dictionary<string, object?>
        {
            ["request_id"] = reqId,
            ["seed"] = seed,
            ["status"] = "incomplete",
            ["steps"] = stepsExecuted,
            ["outcome"] = null,
            ["winners"] = Array.Empty<int>(),
            ["controlled_genome"] = policyMode == "genome" ? controlledGenome : null,
            ["decisions"] = needDecisions ? decisions : null,
            ["cycle"] = firstCycle,
            ["initial_canonical_state"] = initCanon,
            ["final_canonical_state"] = lastCanon,
            ["transcript"] = needTranscript ? transcript : null,
            ["offered_counts"] = offeredCounts,
            ["selected_counts"] = selectedCounts,
        };
    }

    public static int Run(IMetabreakAdapter adapter)
    {
        string host = Environment.GetEnvironmentVariable("METABREAK_HOST") ?? "127.0.0.1";
        int port = int.Parse(Environment.GetEnvironmentVariable("METABREAK_PORT") ?? throw new InvalidOperationException("METABREAK_PORT not set"), CultureInfo.InvariantCulture);
        string nonce = Environment.GetEnvironmentVariable("METABREAK_NONCE") ?? throw new InvalidOperationException("METABREAK_NONCE not set");

        using var client = new TcpClient();
        client.NoDelay = true;
        client.Connect(host, port);
        Socket sock = client.Client;

        var recvBuf = new List<byte>(4096);
        var tmp = new byte[65536];

        void Send(object payload)
        {
            byte[] bytes = Encoding.UTF8.GetBytes(JsonSerializer.Serialize(payload) + "\n");
            int sent = 0;
            while (sent < bytes.Length)
                sent += sock.Send(bytes, sent, bytes.Length - sent, SocketFlags.None);
        }

        string? ReadLine(bool blocking)
        {
            while (true)
            {
                int nl = recvBuf.IndexOf((byte)'\n');
                if (nl >= 0)
                {
                    if (nl > MaxLineBytes)
                    {
                        Send(new Dictionary<string, object> { ["type"] = "error", ["message"] = $"Inbound line exceeded {MaxLineBytes} bytes." });
                        throw new InvalidOperationException("Inbound line exceeded MaxLineBytes.");
                    }
                    byte[] lineBytes = recvBuf.GetRange(0, nl).ToArray();
                    recvBuf.RemoveRange(0, nl + 1);
                    return Encoding.UTF8.GetString(lineBytes).Trim();
                }
                if (recvBuf.Count > MaxLineBytes)
                {
                    Send(new Dictionary<string, object> { ["type"] = "error", ["message"] = $"Inbound line exceeded {MaxLineBytes} bytes." });
                    throw new InvalidOperationException("Inbound line exceeded MaxLineBytes.");
                }
                if (!blocking && !sock.Poll(0, SelectMode.SelectRead))
                    return null;
                int n = sock.Receive(tmp, 0, tmp.Length, SocketFlags.None);
                if (n <= 0) return "";
                for (int i = 0; i < n; i++) recvBuf.Add(tmp[i]);
            }
        }

        var caps = new Dictionary<string, object?>
        {
            ["name"] = adapter.Name,
            ["players"] = adapter.Players,
            ["has_action_key"] = adapter.HasActionKey,
            ["has_canonical_state"] = adapter.HasCanonicalState,
            ["has_cycle_key"] = adapter.HasCycleKey,
            ["has_action_catalog"] = adapter.ActionCatalog is not null,
            ["action_catalog"] = adapter.ActionCatalog,
            ["randomness"] = adapter.Randomness,
            ["protocol_version"] = ProtocolVersion,
            ["supports_rng_self_test"] = true,
        };

        Send(new Dictionary<string, object?>
        {
            ["type"] = "hello",
            ["nonce"] = nonce,
            ["protocol_version"] = ProtocolVersion,
            ["capabilities"] = caps,
        });

        string? readyLine = ReadLine(blocking: true);
        if (string.IsNullOrEmpty(readyLine)) return 0;

        JsonDocument readyDoc;
        try { readyDoc = JsonDocument.Parse(readyLine); }
        catch
        {
            Send(new Dictionary<string, object> { ["type"] = "error", ["message"] = "Malformed JSON in ready handshake." });
            return 0;
        }
        using (readyDoc)
        {
            if (readyDoc.RootElement.ValueKind != JsonValueKind.Object ||
                !readyDoc.RootElement.TryGetProperty("type", out var rt) ||
                rt.ValueKind != JsonValueKind.String ||
                rt.GetString() != "ready")
            {
                Send(new Dictionary<string, object> { ["type"] = "error", ["message"] = "Handshake ready message must be a JSON object with type='ready'." });
                return 0;
            }
        }

        string? activeBatchId = null;
        bool activeCancelled = false;
        var pendingLines = new Queue<string>();

        void PollControl()
        {
            while (true)
            {
                string? l = ReadLine(blocking: false);
                if (string.IsNullOrEmpty(l)) break;
                using var doc = JsonDocument.Parse(l);
                if (doc.RootElement.ValueKind != JsonValueKind.Object)
                {
                    Send(new Dictionary<string, object> { ["type"] = "error", ["message"] = "Inbound message must be a JSON object." });
                    throw new InvalidOperationException("Non-object inbound message.");
                }
                if (doc.RootElement.TryGetProperty("type", out var tp) && tp.ValueKind == JsonValueKind.String && tp.GetString() == "cancel")
                {
                    if (activeBatchId is not null &&
                        doc.RootElement.TryGetProperty("batch_id", out var bid) &&
                        bid.ValueKind == JsonValueKind.String &&
                        bid.GetString() == activeBatchId)
                    {
                        activeCancelled = true;
                    }
                }
                else
                {
                    pendingLines.Enqueue(l);
                }
            }
        }

        while (true)
        {
            string? line = pendingLines.Count > 0 ? pendingLines.Dequeue() : ReadLine(blocking: true);
            if (string.IsNullOrEmpty(line)) break;

            using var doc = JsonDocument.Parse(line);
            if (doc.RootElement.ValueKind != JsonValueKind.Object ||
                !doc.RootElement.TryGetProperty("type", out var tEl) ||
                tEl.ValueKind != JsonValueKind.String)
            {
                Send(new Dictionary<string, object> { ["type"] = "error", ["message"] = "Inbound message must be a JSON object with string 'type'." });
                break;
            }

            string mtype = tEl.GetString()!;
            if (mtype == "shutdown") break;
            if (mtype == "cancel") continue; // Ignore late/idle cancel

            if (mtype == "rng_test")
            {
                var vectors = new List<Dictionary<string, object>>();
                foreach (var sEl in doc.RootElement.GetProperty("seeds").EnumerateArray())
                {
                    long sLong = sEl.GetInt64();
                    var rng = new SeededRng(unchecked((uint)sLong));
                    uint w0 = rng.NextWord();
                    bool n1Ok = rng.Int(1) == 0;
                    uint w1 = rng.NextWord();
                    uint w2 = rng.NextWord();
                    uint w3 = rng.NextWord();
                    vectors.Add(new Dictionary<string, object>
                    {
                        ["seed"] = sLong,
                        ["words"] = new[] { w0, w1, w2, w3 },
                        ["n1_no_draw_ok"] = n1Ok,
                    });
                }
                Send(new Dictionary<string, object> { ["type"] = "rng_test_result", ["vectors"] = vectors });
            }
            else if (mtype == "run_batch")
            {
                activeBatchId = doc.RootElement.GetProperty("batch_id").GetString()!;
                activeCancelled = false;
                foreach (var reqEl in doc.RootElement.GetProperty("requests").EnumerateArray())
                {
                    PollControl();
                    if (activeCancelled) break;
                    var res = RunCanonicalEpisode(adapter, reqEl);
                    Send(new Dictionary<string, object?>
                    {
                        ["type"] = "episode_result",
                        ["batch_id"] = activeBatchId,
                        ["request_id"] = reqEl.GetProperty("request_id").GetString()!,
                        ["result"] = res,
                    });
                }
                string finishedId = activeBatchId;
                bool wasCancelled = activeCancelled;
                activeBatchId = null;
                activeCancelled = false;
                Send(new Dictionary<string, object>
                {
                    ["type"] = "batch_done",
                    ["batch_id"] = finishedId,
                    ["cancelled"] = wasCancelled,
                });
            }
        }

        return 0;
    }
}
