namespace Metabreak;

/// <summary>
/// Reference Pure-C# .NET Nim 3-Pile fixture matching examples/nim-skew.ts bit-for-bit,
/// plus `--buggy` injected pile-2 off-by-one mode for differential parity testing.
/// </summary>
public sealed class NimFixtureAdapter : IMetabreakAdapter
{
    private readonly bool _injectBug;

    public NimFixtureAdapter(bool injectBug = false) => _injectBug = injectBug;

    public string Name => _injectBug ? "Nim 3-Pile (.NET Buggy Accelerator)" : "Nim 3-Pile (.NET Fixture)";
    public int Players => 2;
    public string? Randomness => "deterministic";
    public bool HasActionKey => true;
    public bool HasCanonicalState => true;
    public bool HasCycleKey => false;
    public IReadOnlyList<string>? ActionCatalog => null;

    private sealed record NimState(int[] Piles, int TurnPlayer, int Moves);
    private sealed record NimMove(int Pile, int Take);

    public object Reset(long seed)
    {
        // Safe for uint32 max (4294967295) and negative int.MinValue without overflow
        long absSeed = seed < 0 ? unchecked(-(long)seed) : seed;
        int shift = (int)(absSeed % 3);
        return new NimState(new[] { 3 + shift, 5, 7 - shift }, 0, 0);
    }

    public int? Actor(object stateObj)
    {
        var s = (NimState)stateObj;
        return (s.Piles[0] + s.Piles[1] + s.Piles[2]) == 0 ? null : s.TurnPlayer;
    }

    public IReadOnlyList<object> Legal(object stateObj)
    {
        var s = (NimState)stateObj;
        var moves = new List<object>();
        for (int p = 0; p < 3; p++)
        {
            for (int take = 1; take <= s.Piles[p]; take++)
                moves.Add(new NimMove(p, take));
        }
        return moves;
    }

    public string ActionKey(object stateObj, object actionObj)
    {
        var m = (NimMove)actionObj;
        return $"take/{m.Pile}/{m.Take}";
    }

    public object? Step(object stateObj, object actionObj)
    {
        var s = (NimState)stateObj;
        var m = (NimMove)actionObj;
        var next = (int[])s.Piles.Clone();
        int take = m.Take;
        if (_injectBug && s.Moves >= 2 && m.Pile == 2 && next[2] > take)
            take += 1;
        next[m.Pile] -= take;
        return new NimState(next, s.TurnPlayer == 0 ? 1 : 0, s.Moves + 1);
    }

    public Outcome? Outcome(object stateObj)
    {
        if (Actor(stateObj) is not null) return null;
        var s = (NimState)stateObj;
        int winner = s.TurnPlayer == 0 ? 1 : 0;
        double score = 100 - s.Moves;
        return new Outcome(winner == 0 ? new[] { score, 0.0 } : new[] { 0.0, score }, new[] { winner });
    }

    public object CanonicalState(object stateObj)
    {
        var s = (NimState)stateObj;
        return new Dictionary<string, object>
        {
            ["moves"] = s.Moves,
            ["piles"] = s.Piles,
            ["turnPlayer"] = s.TurnPlayer,
        };
    }

    public string CycleKey(object stateObj) => Fingerprint(stateObj);

    public string Fingerprint(object stateObj)
    {
        var s = (NimState)stateObj;
        return $"p{s.TurnPlayer}:[{s.Piles[0]},{s.Piles[1]},{s.Piles[2]}]:m{s.Moves}";
    }
}

public static class Program
{
    public static int Main(string[] args)
    {
        bool buggy = args.Contains("--buggy");
        return MetabreakWorkerRunner.Run(new NimFixtureAdapter(buggy));
    }
}
