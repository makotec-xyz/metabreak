import { createRequire } from "node:module";
import type { Outcome, PortableAdapter } from "../../dist/index.js";

/**
 * Real-World Adapter #2: `reversi` (MIT open-source 2P Othello/Reversi engine).
 * Requires `reversi` installed (set REVERSI_PATH or install in /tmp/metabreak-real-games).
 */
const require = createRequire(import.meta.url);
const reversiPath =
  process.env.REVERSI_PATH ?? "/tmp/metabreak-real-games/node_modules/reversi";
const { Game } = require(reversiPath) as {
  Game: new () => {
    _nextPieceType: "BLACK" | "WHITE";
    isEnded: boolean;
    board: {
      getPlaceableSquares(pieceType: "BLACK" | "WHITE"): Array<{ rowIndex: number; colIndex: number }>;
      countByPieceType(): { BLACK: number; WHITE: number; BLANK: number };
      toText(): string;
    };
    proceed(rowIndex: number, colIndex: number): unknown;
  };
};

interface ReversiState {
  game: InstanceType<typeof Game>;
}

interface ReversiMove {
  row: number;
  col: number;
}

const reversiAdapter: PortableAdapter<ReversiState, ReversiMove> = {
  name: "reversi (Real 2P Othello)",
  players: 2,
  randomness: "deterministic",

  reset(_seed: number): ReversiState {
    return { game: new Game() };
  },

  actor(state: ReversiState): number | null {
    if (state.game.isEnded) return null;
    return state.game._nextPieceType === "BLACK" ? 0 : 1;
  },

  legal(state: ReversiState): readonly ReversiMove[] {
    const sqs = state.game.board.getPlaceableSquares(state.game._nextPieceType);
    return sqs.map((s) => ({ row: s.rowIndex, col: s.colIndex }));
  },

  actionKey(_state: ReversiState, move: ReversiMove): string {
    return `r${move.row}c${move.col}`;
  },

  step(state: ReversiState, move: ReversiMove): void {
    state.game.proceed(move.row, move.col);
  },

  outcome(state: ReversiState): Outcome | null {
    if (!state.game.isEnded) return null;
    const c = state.game.board.countByPieceType();
    const winners = c.BLACK > c.WHITE ? [0] : c.WHITE > c.BLACK ? [1] : [0, 1];
    return { scores: [c.BLACK, c.WHITE], winners };
  },

  canonicalState(state: ReversiState): unknown {
    return {
      board: state.game.board.toText(),
      ended: state.game.isEnded,
      turn: state.game._nextPieceType,
    };
  },

  fingerprint(state: ReversiState): string {
    return `${state.game._nextPieceType}:${state.game.board.toText().replace(/\s+/g, "")}`;
  },
};

export default reversiAdapter;
