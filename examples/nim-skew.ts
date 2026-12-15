import type { MetabreakAdapter, Outcome } from "../dist/index.js";

/**
 * Example 2: Clean 2-Player Sequential Nim (functional immutable step).
 *
 * Three piles `[3, 5, 7]` (varied slightly by seed). Active player removes
 * 1..pile stones from any non-empty pile; player who takes the last stone wins.
 */

interface NimState {
  piles: readonly [number, number, number];
  turnPlayer: 0 | 1;
  moves: number;
}

interface NimMove {
  pile: 0 | 1 | 2;
  take: number;
  label: string;
}

const nimSkew: MetabreakAdapter<NimState, NimMove> = {
  name: "Nim 3-Pile (2P Functional Demo)",
  players: 2,

  reset(seed: number): NimState {
    const shift = Math.abs(seed) % 3;
    return {
      piles: [3 + shift, 5, 7 - shift],
      turnPlayer: 0,
      moves: 0,
    };
  },

  actor(state: NimState): number | null {
    const total = state.piles[0] + state.piles[1] + state.piles[2];
    return total === 0 ? null : state.turnPlayer;
  },

  legal(state: NimState): readonly NimMove[] {
    const moves: NimMove[] = [];
    for (let p = 0 as 0 | 1 | 2; p < 3; p = (p + 1) as 0 | 1 | 2) {
      const count = state.piles[p];
      for (let take = 1; take <= count; take++) {
        moves.push({ pile: p, take, label: `pile${p}:-${take}` });
      }
    }
    return moves;
  },

  step(state: NimState, action: NimMove): NimState {
    const next: [number, number, number] = [state.piles[0], state.piles[1], state.piles[2]];
    next[action.pile] -= action.take;
    return {
      piles: next,
      turnPlayer: state.turnPlayer === 0 ? 1 : 0,
      moves: state.moves + 1,
    };
  },

  outcome(state: NimState): Outcome | null {
    if (this.actor(state) !== null) return null;
    // The player who just moved took the last stone
    const winner = state.turnPlayer === 0 ? 1 : 0;
    return {
      scores: winner === 0 ? [100 - state.moves, 0] : [0, 100 - state.moves],
      winners: [winner],
    };
  },

  fingerprint(state: NimState): string {
    return `p${state.turnPlayer}:[${state.piles.join(",")}]`;
  },
};

export default nimSkew;
