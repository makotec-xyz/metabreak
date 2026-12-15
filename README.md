# Metabreak CLI

Zero-dependency adversarial **check**, **existence-proof hunting**, and **deterministic replay** for `1..N` player sequential strategy games (TypeScript / Node.js >= 22.6).

## Quickstart

```bash
npm install
npm run build

# 1. Run invariant, determinism & random-play telemetry checks
node dist/cli.js check examples/broken-deckbuilder.ts

# 2. Hunt existence proofs (fastest win, max score, infinite state cycles)
node dist/cli.js hunt examples/broken-deckbuilder.ts --seconds 2

# 3. Replay any saved failure or hunted break deterministically
node dist/cli.js replay .metabreak/traces/hunt-cycle-s1.json
```

Every `check` and `hunt` writes:
- `.metabreak/check-report.v1.json` (schema in `schemas/check-report.v1.json`)
- `.metabreak/traces/*.json` (reproducible `seed + actionIndex[]` traces)
- `.metabreak/balance-card.html` (Dark Mako lab receipt card)
- `.metabreak/balance-card.svg` (shareable SVG for READMEs / X / Discord)

## 6-Method Adapter Contract

Implement `MetabreakAdapter<S, A>` for any `1..N` sequential game (supports both mutable `step(): void` and functional `step(): S` — deterministic replay uses only `seed + number[]`, requiring zero snapshotting):

```ts
export interface MetabreakAdapter<S = unknown, A = unknown> {
  readonly name: string;
  readonly players: number; // 1 (solo roguelike/deckbuilder) or 2..N
  reset(seed: number): S;
  actor(state: S): number | null; // 0..players-1, or null when terminal
  legal(state: S): readonly A[];
  step(state: S, action: A): S | void;
  outcome(state: S): { scores: number[]; winners?: number[] } | null;
  fingerprint(state: S): string;
}
```

Scaffold one with:

```bash
npx metabreak init my-game.adapter.ts
```

## Commands

| Command | Purpose |
| :--- | :--- |
| `metabreak init [file]` | Scaffold a starter 6-method `.ts` adapter. |
| `metabreak check <adapter>` | Seeded uniform-random rollouts: determinism check, invariants (exceptions, empty `legal()`, invalid `actor`/`outcome`, stall limit), trace shrinking, exact 95% Wilson CIs (`random-play telemetry — not a strategic balance verdict`). |
| `metabreak hunt <adapter>` | Mutates `seed + actionIndex[]` to hunt `fastest_win` (`solo` / `vs_random` / `cooperative_bound`), `max_score`, `cycle` (repeated `fingerprint`), and rare/unseen action telemetry. |
| `metabreak replay <trace.json>` | Replays from `reset(seed)` step-by-step and verifies exact reproduction. |
| `metabreak diff <base.json> <head.json>` | Compares two `check-report.v1.json` files for new/fixed failures and hunt deltas (`--fail-on-regression` for CI). |

## License

MIT — Built by Makotec ([metabreak.gg](https://metabreak.gg))
