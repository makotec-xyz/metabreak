import type { PortableAdapter, Outcome } from "../dist/index.js";

/**
 * Example 2: Clean 2-Player Sequential Nim (functional immutable step).
 * Implements PortableAdapter (`actionKey`, `canonicalState`, `randomness: "deterministic"`)
 * so it serves as the reference fixture for JS <-> Python differential parity.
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

const nimSkew: PortableAdapter<NimState, NimMove> = {
  name: "Nim 3-Pile (2P Functional Demo)",
  players: 2,
  randomness: "deterministic",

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

  actionKey(_state: NimState, action: NimMove): string {
    return `take/${action.pile}/${action.take}`;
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
    const winner = state.turnPlayer === 0 ? 1 : 0;
    return {
      scores: winner === 0 ? [100 - state.moves, 0] : [0, 100 - state.moves],
      winners: [winner],
    };
  },

  canonicalState(state: NimState): unknown {
    return {
      moves: state.moves,
      piles: [...state.piles],
      turnPlayer: state.turnPlayer,
    };
  },

  fingerprint(state: NimState): string {
    return `p${state.turnPlayer}:[${state.piles.join(",")}]:m${state.moves}`;
  },
};

export default nimSkew;
