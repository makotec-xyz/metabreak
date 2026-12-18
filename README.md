# Metabreak CLI

Zero-dependency adversarial **check**, **generational existence-proof hunting**, **strict semantic replay**, and **cross-runtime differential parity** for `1..N` player sequential strategy games (TypeScript / Node.js >= 22.18.0).

**Website:** [metabreak.dev](https://metabreak.dev)

## Open-Core Architecture: Two Execution Planes, One Conformance Spec

- **Plane 1 — Open-Source Verification & Discovery (MIT, this repo):**
  - Free local CLI (`init`, `check`, `hunt`, `replay`, `diff`, `parity`, `verify-worker`), Dark Mako HTML/SVG Balance Cards, and drop-in GitHub Action (`action.yml`).
  - **JS/TS** adapters run **in-process** at native speed; external runtimes run as persistent single-file Protocol v1 workers over **ephemeral loopback TCP + byte-bounded UTF-8 NDJSON + env-var session nonce**:
    - **Python stdlib** (`workers/python/metabreak_worker.py`) — live-certified (`verify-worker --mode both`)
    - **Pure-C# `.NET` 8** (`workers/dotnet/MetabreakWorker.cs`) — zero `UnityEngine` dependency, live-certified (`verify-worker --mode both`)
    - **Godot 4 GDScript** (`workers/godot/metabreak_worker.gd`) — *experimental / unverified-binary* (pure `RefCounted` rules adapters)
- **Plane 2 — Multi-Seed RL & Cloud Patch-CI (Separate studio tier):**
  - High-throughput vectorized self-play uses **upstream `pufferlib` as a dependency — never forked or duplicated**.
  - Shares the canonical game spec, semantic action keys, and differential parity corpus with Plane 1.

## Quickstart

Try the zero-checkout bundled demo right now (runs `check` + `hunt` + `replay` and writes a `1200×630` Tactical Receipt SVG/HTML card):

```bash
npx github:makotec-xyz/metabreak demo
```

Or run locally from source:

```bash
npm install
npm run build

# 0. Run the zero-checkout demo (check + hunt + cycle replay)
node dist/cli.js demo

# 1. Run invariant, determinism & random-play telemetry checks
node dist/cli.js check examples/broken-deckbuilder.ts

# 2. Generational hunt for fastest win, max score, and infinite state cycles
node dist/cli.js hunt examples/broken-deckbuilder.ts --seconds 2

# 3. Deterministically replay any saved ExactTrace v2 file (explicit trusted --adapter or --cmd required)
node dist/cli.js replay .metabreak/traces/hunt-cycle-s1.json --adapter examples/broken-deckbuilder.ts

# 4. Certify the Python stdlib worker (Protocol + Fixture modes)
node dist/cli.js verify-worker \
  --cmd "python3 workers/python/metabreak_worker.py workers/python/nim_fixture.py" \
  --mode both --fixture examples/nim-skew.ts

# 5. Build & certify the Pure-C# .NET worker (zero UnityEngine dependency)
dotnet build workers/dotnet/MetabreakWorker.csproj -c Release
node dist/cli.js verify-worker \
  --cmd "dotnet workers/dotnet/bin/Release/net8.0/MetabreakWorker.dll" \
  --mode both --fixture examples/nim-skew.ts

# 6. Run JS <-> C# differential parity
node dist/cli.js parity \
  --authoritative examples/nim-skew.ts \
  --accelerator "cmd:dotnet workers/dotnet/bin/Release/net8.0/MetabreakWorker.dll"
```

## Install as an MCP (Claude Code / Cursor / Codex / Antigravity)

Add Metabreak as a zero-dependency local stdio MCP server (`metabreak_demo`, `metabreak_check`, `metabreak_hunt`, `metabreak_replay`, `metabreak_diff`, `metabreak_parity`):

```json
{
  "mcpServers": {
    "metabreak": {
      "command": "npx",
      "args": ["-y", "github:makotec-xyz/metabreak", "mcp"]
    }
  }
}
```

## GitHub Action (Drop-In Patch CI)

```yaml
- uses: makotec-xyz/metabreak@main
  with:
    adapter: examples/broken-deckbuilder.ts
    command: hunt
    seconds: "5"
    baseline-report: .metabreak/baseline.json
    fail-on-regression: "true"
```

## Tiered Adapter Contract

### CoreAdapter (6 methods — zero-friction `check` / `hunt` / `replay`)
Supports both mutable (`step(): void`) and functional (`step(): S`) engines:

```ts
export interface CoreAdapter<S = unknown, A = unknown> {
  readonly name: string;
  readonly players: number; // 1 (solo) or 2..N
  reset(seed: number): S;
  actor(state: S): number | null;
  legal(state: S): readonly A[];
  step(state: S, action: A): S | void;
  outcome(state: S): { scores: number[]; winners?: number[] } | null;
  fingerprint(state: S): string;
}
```

### PortableAdapter (optional overrides — required for cross-runtime `parity`)
- `actionKey(state, action): string` — unique semantic action ID (default uses fail-closed Unicode code-point-sorted canonical JSON; duplicates fail closed).
- `canonicalState(state): unknown` — structured state containing all fields affecting future transitions/rewards.
- `cycleKey(state): string` — optional state projection for loop detection.
- `actionCatalog(): readonly string[]` — optional full catalog of action keys so `hunt` reports unreachable/dead actions.
- `randomness: "deterministic" | "seeded" | "tape_driven"` — mandatory declaration for `metabreak parity` (`tape_driven` fails closed until chance-tape exchange ships).

Wrapping a browser/Canvas/DOM game? See [`docs/browser-shim.md`](docs/browser-shim.md).

## License

MIT — Built by Makotec ([metabreak.dev](https://metabreak.dev))
