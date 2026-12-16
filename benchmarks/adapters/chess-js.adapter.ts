import { pathToFileURL } from "node:url";
import type { Outcome, PortableAdapter } from "../../dist/index.js";

/**
 * Real-World Adapter #1: `chess.js` (BSD-2-Clause open-source 2P FIDE Chess engine).
 * Requires `chess.js` installed (set CHESS_JS_PATH or install in /tmp/metabreak-real-games).
 */
const chessModulePath =
  process.env.CHESS_JS_PATH ??
  "/tmp/metabreak-real-games/node_modules/chess.js/dist/esm/chess.js";
const { Chess } = (await import(pathToFileURL(chessModulePath).href)) as {
  Chess: new () => {
    turn(): "w" | "b";
    isGameOver(): boolean;
    isCheckmate(): boolean;
    moves(): string[];
    move(san: string): unknown;
    fen(): string;
  };
};

interface ChessState {
  game: InstanceType<typeof Chess>;
  plies: number;
}

const chessAdapter: PortableAdapter<ChessState, string> = {
  name: "chess.js (Real 2P Chess)",
  players: 2,
  randomness: "deterministic",

  reset(_seed: number): ChessState {
    return { game: new Chess(), plies: 0 };
  },

  actor(state: ChessState): number | null {
    if (state.game.isGameOver()) return null;
    return state.game.turn() === "w" ? 0 : 1;
  },

  legal(state: ChessState): readonly string[] {
    return state.game.moves();
  },

  actionKey(_state: ChessState, move: string): string {
    return move;
  },

  step(state: ChessState, move: string): void {
    state.game.move(move);
    state.plies += 1;
  },

  outcome(state: ChessState): Outcome | null {
    if (!state.game.isGameOver()) return null;
    if (state.game.isCheckmate()) {
      // Side to move is checkmated -> previous mover won
      const winner = state.game.turn() === "w" ? 1 : 0;
      const bonus = Math.max(1, 200 - state.plies);
      return {
        scores: winner === 0 ? [bonus, 0] : [0, bonus],
        winners: [winner],
      };
    }
    return { scores: [0, 0], winners: [0, 1] };
  },

  canonicalState(state: ChessState): unknown {
    return { fen: state.game.fen(), plies: state.plies };
  },

  cycleKey(state: ChessState): string {
    // Position key without halfmove/fullmove clocks -> catches repetition cycles (e.g. Nf3 Nf6 Ng1 Ng8)
    return state.game.fen().split(" ").slice(0, 4).join(" ");
  },

  fingerprint(state: ChessState): string {
    return state.game.fen();
  },
};

export default chessAdapter;
