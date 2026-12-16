# Metabreak CLI

Zero-dependency adversarial **check**, **generational existence-proof hunting**, **strict semantic replay**, and **cross-runtime differential parity** for `1..N` player sequential strategy games (TypeScript / Node.js >= 22.6).

## Architecture: Two Execution Planes, One Conformance Spec

- **Plane 1 — Verification & Discovery (`EpisodeExecutor`, this repo):**
  - TypeScript control plane owns 100% of CLI UX, generational `hunt`, trace shrinking, strictly binomial 95% Wilson CIs, `diff`, HTML/SVG Balance Cards, and differential parity.
  - JS/TS adapters run **in-process** at native speed; external runtimes (Python stdlib today; pure-C# `.NET` and Godot 4 next) run as persistent single-file workers over **ephemeral loopback TCP + bounded UTF-8 NDJSON + env-var session nonce** with adaptive episode batching (`check: 32–256`, `hunt: 4–16`, `shrink/replay: 1`, `parity: 1–32`).
- **Plane 2 — High-Throughput Multi-Seed RL (`VectorSimulator`, separate Python/C99 plane):**
  - Uses **upstream `pufferlib` as a dependency — never forked or duplicated**.
  - Shares only the canonical game spec, semantic action keys, and differential parity corpus with Plane 1.

## Quickstart

```bash
npm install
npm run build

# 1. Run invariant, determinism & random-play telemetry checks
node dist/cli.js check examples/broken-deckbuilder.ts

# 2. Generational hunt for fastest win, max score, and infinite state cycles
node dist/cli.js hunt examples/broken-deckbuilder.ts --seconds 2

# 3. Deterministically replay any saved ExactTrace v2 file
node dist/cli.js replay .metabreak/traces/hunt-cycle-s1.json

# 4. Certify the Python stdlib worker (Protocol + Fixture modes)
node dist/cli.js verify-worker \
  --cmd "python3 workers/python/metabreak_worker.py workers/python/nim_fixture.py" \
  --mode both --fixture examples/nim-skew.ts

# 5. Run JS <-> Python differential parity
node dist/cli.js parity \
  --authoritative examples/nim-skew.ts \
  --accelerator "cmd:python3 workers/python/metabreak_worker.py workers/python/nim_fixture.py"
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
- `actionKey(state, action): string` — unique semantic action ID (default uses fail-closed recursively key-sorted canonical JSON; duplicates fail closed).
- `canonicalState(state): unknown` — structured state containing all fields affecting future transitions/rewards.
- `cycleKey(state): string` — optional state projection for loop detection.
- `randomness: "deterministic" | "seeded" | "tape_driven"` — mandatory declaration for `metabreak parity`.

## License

MIT — Built by Makotec ([metabreak.gg](https://metabreak.gg))
