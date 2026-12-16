import type { PortableAdapter, Outcome } from "../dist/index.js";

/**
 * Example 1: 1-Player Solo Roguelike Deckbuilder (mutable step).
 *
 * Intentionally contains 3 classic strategy-game bugs so `metabreak check` and
 * `metabreak hunt` immediately discover reproducible ExactTrace v2 proofs:
 *   1. Infinite-mana combo cycle (`spark_ritual` <-> `echo_crystal`) with identical cycleKey.
 *   2. 2-action Turn-1 boss kill exploit (`overcharge` -> `shatter_lance` = 20 dmg vs 20 HP boss).
 *   3. Rare crash bug (`unstable_transmute` throws when `turn >= 2 && mana === 0 && block === 0`).
 */

interface DeckState {
  seed: number;
  turn: number;
  hp: number;
  bossHp: number;
  mana: number;
  block: number;
  doubled: boolean;
  score: number;
}

type DeckAction =
  | "strike"
  | "defend"
  | "spark_ritual"
  | "echo_crystal"
  | "overcharge"
  | "shatter_lance"
  | "unstable_transmute"
  | "end_turn";

const ALL_ACTIONS: readonly DeckAction[] = [
  "strike",
  "defend",
  "spark_ritual",
  "echo_crystal",
  "overcharge",
  "shatter_lance",
  "unstable_transmute",
  "end_turn",
];

const brokenDeckbuilder: PortableAdapter<DeckState, DeckAction> = {
  name: "Broken Deckbuilder (1P Demo)",
  players: 1,
  randomness: "deterministic",

  reset(seed: number): DeckState {
    const bonusHp = Math.abs(seed) % 5;
    return {
      seed,
      turn: 1,
      hp: 16 + bonusHp,
      bossHp: 20,
      mana: 3,
      block: 0,
      doubled: false,
      score: 0,
    };
  },

  actor(state: DeckState): number | null {
    if (state.bossHp <= 0 || state.hp <= 0 || state.turn > 12) {
      return null;
    }
    return 0;
  },

  legal(state: DeckState): readonly DeckAction[] {
    const actions: DeckAction[] = [];
    if (state.mana >= 1) {
      actions.push("strike", "defend", "overcharge");
    }
    if (state.mana >= 2) {
      actions.push("shatter_lance");
    }
    if (state.mana < 4) {
      actions.push("spark_ritual");
    }
    if (state.mana >= 1) {
      actions.push("echo_crystal");
    }
    if (state.turn >= 2) {
      actions.push("unstable_transmute");
    }
    actions.push("end_turn");
    return actions;
  },

  actionKey(_state: DeckState, action: DeckAction): string {
    return action;
  },

  actionCatalog(): readonly string[] {
    return ALL_ACTIONS;
  },

  step(state: DeckState, action: DeckAction): void {
    switch (action) {
      case "strike": {
        state.mana -= 1;
        const dmg = state.doubled ? 10 : 5;
        state.doubled = false;
        state.bossHp -= dmg;
        state.score += dmg * 10;
        break;
      }
      case "defend": {
        state.mana -= 1;
        state.block += 5;
        state.score += 10;
        break;
      }
      case "overcharge": {
        state.mana -= 1;
        state.doubled = true;
        break;
      }
      case "shatter_lance": {
        state.mana -= 2;
        const dmg = state.doubled ? 20 : 10;
        state.doubled = false;
        state.bossHp -= dmg;
        state.score += dmg * 15;
        break;
      }
      case "spark_ritual": {
        state.mana += 1;
        break;
      }
      case "echo_crystal": {
        state.mana -= 1;
        break;
      }
      case "unstable_transmute": {
        if (state.mana === 0 && state.block === 0) {
          throw new Error(
            "Zero-mana division in unstable_transmute damage formula (turn=" + state.turn + ")"
          );
        }
        const dmg = Math.floor(12 / Math.max(1, state.mana));
        state.mana = 0;
        state.bossHp -= dmg;
        state.score += dmg * 20;
        break;
      }
      case "end_turn": {
        const incoming = Math.max(0, 6 - state.block);
        state.hp -= incoming;
        state.block = 0;
        state.mana = 3;
        state.doubled = false;
        state.turn += 1;
        break;
      }
    }
  },

  outcome(state: DeckState): Outcome | null {
    if (this.actor(state) !== null) return null;
    const won = state.bossHp <= 0 && state.hp > 0;
    const finalScore = won
      ? state.score + state.hp * 25 + Math.max(0, 12 - state.turn) * 50
      : state.score;
    return {
      scores: [finalScore],
      winners: won ? [0] : [],
    };
  },

  canonicalState(state: DeckState): unknown {
    return {
      block: state.block,
      bossHp: state.bossHp,
      doubled: state.doubled,
      hp: state.hp,
      mana: state.mana,
      score: state.score,
      turn: state.turn,
    };
  },

  cycleKey(state: DeckState): string {
    return `t${state.turn}:hp${state.hp}:b${state.bossHp}:m${state.mana}:blk${state.block}:d${
      state.doubled ? 1 : 0
    }`;
  },

  fingerprint(state: DeckState): string {
    return `t${state.turn}:hp${state.hp}:b${state.bossHp}:m${state.mana}:blk${state.block}:d${
      state.doubled ? 1 : 0
    }:s${state.score}`;
  },
};

export default brokenDeckbuilder;
