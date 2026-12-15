import {
  type HuntFinding,
  type HuntModeLabel,
  type HuntReport,
  type MetabreakAdapter,
  applyStep,
  formatActionLabel,
} from "./adapter.js";
import { deriveWinners, validateOutcome } from "./check.js";
import { SeededRng } from "./rng.js";
import { round2, round4 } from "./stats.js";

export interface HuntOptions {
  maxSeconds?: number;
  maxSteps?: number;
  seedStart?: number;
  /** For 2P+ games: 'vs_random' (control seat 0 vs random) or 'cooperative_bound' (control all seats). Ignored for 1P ('solo'). */
  multiplayerMode?: "vs_random" | "cooperative_bound";
}

interface Candidate {
  seed: number;
  actions: number[];
  steps: number;
  won: boolean;
  score: number;
  winners: number[];
  cycle?: {
    fingerprint: string;
    startStep: number;
    endStep: number;
    actions: number[];
  };
}

function evaluateCandidate<S, A>(
  adapter: MetabreakAdapter<S, A>,
  seed: number,
  guidedActions: readonly number[],
  maxSteps: number,
  mode: HuntModeLabel,
  actionCounts: Map<string, number>,
  rng: SeededRng
): Candidate | null {
  let state: S;
  try {
    state = adapter.reset(seed);
  } catch {
    return null;
  }

  const oppRng = new SeededRng((seed ^ 0x517cc1b7) >>> 0);
  const actions: number[] = [];
  const seenFingerprints = new Map<string, number>();

  try {
    seenFingerprints.set(String(adapter.fingerprint(state)), 0);
  } catch {
    return null;
  }

  let cycle: Candidate["cycle"];

  for (let step = 0; step < maxSteps; step++) {
    let active: number | null;
    try {
      active = adapter.actor(state);
    } catch {
      return null;
    }

    if (active === null) {
      try {
        const out = adapter.outcome(state);
        if (validateOutcome(out, adapter.players) !== null || !out) return null;
        const winners = deriveWinners(out, adapter.players);
        const won = winners.includes(0);
        return {
          seed,
          actions,
          steps: step,
          won,
          score: out.scores[0],
          winners,
          cycle,
        };
      } catch {
        return null;
      }
    }

    let legalActions: readonly A[];
    try {
      legalActions = adapter.legal(state);
    } catch {
      return null;
    }
    if (!Array.isArray(legalActions) || legalActions.length === 0) return null;

    // Sample action labels for unseen/rare action telemetry
    for (let i = 0; i < legalActions.length; i++) {
      const label = formatActionLabel(legalActions[i]);
      actionCounts.set(label, (actionCounts.get(label) ?? 0) + 1);
    }

    let idx: number;
    const isControlled = mode === "solo" || mode === "cooperative_bound" || active === 0;
    if (isControlled) {
      if (step < guidedActions.length) {
        idx = guidedActions[step] % legalActions.length;
      } else {
        idx = rng.int(legalActions.length);
      }
    } else {
      // vs_random opponent seat: deterministic from seed so replay is 100% reproducible!
      idx = oppRng.int(legalActions.length);
    }

    actions.push(idx);
    try {
      state = applyStep(adapter, state, legalActions[idx]);
    } catch {
      return null;
    }

    let fp: string;
    try {
      fp = String(adapter.fingerprint(state));
    } catch {
      return null;
    }

    const prevStep = seenFingerprints.get(fp);
    if (prevStep !== undefined && !cycle) {
      cycle = {
        fingerprint: fp,
        startStep: prevStep,
        endStep: step + 1,
        actions: [...actions],
      };
    } else if (prevStep === undefined) {
      seenFingerprints.set(fp, step + 1);
    }
  }

  // Non-terminal at maxSteps: still return if cycle found!
  if (cycle) {
    return {
      seed,
      actions,
      steps: maxSteps,
      won: false,
      score: -Infinity,
      winners: [],
      cycle,
    };
  }
  return null;
}

function mutateActions(base: readonly number[], rng: SeededRng): number[] {
  if (base.length === 0) return [];
  const roll = rng.next();
  if (roll < 0.4) {
    // Truncate at random point and let evaluator explore a new suffix
    const cut = rng.int(base.length);
    return base.slice(0, cut);
  }
  if (roll < 0.75) {
    // Point mutation on 1-2 indices
    const next = [...base];
    const edits = rng.next() < 0.5 ? 1 : 2;
    for (let e = 0; e < edits; e++) {
      const pos = rng.int(next.length);
      next[pos] = rng.int(64);
    }
    return next;
  }
  // Delete one action to tighten shortest win / cycle
  const del = rng.int(base.length);
  return base.slice(0, del).concat(base.slice(del + 1));
}

export function runHunt<S, A>(
  adapter: MetabreakAdapter<S, A>,
  options: HuntOptions = {}
): HuntReport {
  const maxSeconds = options.maxSeconds ?? 3;
  const maxSteps = options.maxSteps ?? 120;
  const seedStart = options.seedStart ?? 1;
  const mode: HuntModeLabel =
    adapter.players === 1 ? "solo" : options.multiplayerMode ?? "vs_random";

  const t0 = performance.now();
  const deadline = t0 + maxSeconds * 1000;
  const rng = new SeededRng((seedStart * 2654435761) >>> 0);

  let episodesEvaluated = 0;
  const actionCounts = new Map<string, number>();

  let bestWin: Candidate | null = null;
  let bestScore: Candidate | null = null;
  let bestCycle: { seed: number; cycle: NonNullable<Candidate["cycle"]> } | null = null;

  const elites: Candidate[] = [];
  let nextSeed = seedStart;

  while (episodesEvaluated < 50 || performance.now() < deadline) {
    if (episodesEvaluated >= 25000) break;

    let seed: number;
    let guided: number[] = [];

    if (elites.length > 0 && rng.next() < 0.65) {
      const parent = elites[rng.int(elites.length)];
      seed = parent.seed;
      guided = mutateActions(parent.actions, rng);
    } else {
      seed = nextSeed++;
      guided = [];
    }

    const res = evaluateCandidate(adapter, seed, guided, maxSteps, mode, actionCounts, rng);
    episodesEvaluated++;
    if (!res) continue;

    if (res.won) {
      if (!bestWin || res.steps < bestWin.steps) {
        bestWin = res;
        elites.push(res);
      }
    }

    if (Number.isFinite(res.score)) {
      if (!bestScore || res.score > bestScore.score) {
        bestScore = res;
        elites.push(res);
      }
    }

    if (res.cycle) {
      const cycleLen = res.cycle.endStep - res.cycle.startStep;
      const bestLen = bestCycle
        ? bestCycle.cycle.endStep - bestCycle.cycle.startStep
        : Infinity;
      if (
        !bestCycle ||
        res.cycle.endStep < bestCycle.cycle.endStep ||
        (res.cycle.endStep === bestCycle.cycle.endStep && cycleLen < bestLen)
      ) {
        bestCycle = { seed: res.seed, cycle: res.cycle };
        elites.push({
          ...res,
          actions: res.cycle.actions,
        });
      }
    }

    // Keep elite pool bounded
    if (elites.length > 24) {
      elites.splice(0, elites.length - 24);
    }
  }

  const elapsedMs = round2(Math.max(0.1, performance.now() - t0));

  const fastest_win: HuntFinding | null = bestWin
    ? {
        kind: "fastest_win",
        mode,
        seed: bestWin.seed,
        steps: bestWin.steps,
        score: bestWin.score,
        winners: bestWin.winners,
        actions: bestWin.actions,
        trace_file: `traces/hunt-fastest-win-s${bestWin.seed}.json`,
        message: `Win in ${bestWin.steps} steps (mode=${mode}, seed=${bestWin.seed}, score=${bestWin.score}).`,
      }
    : null;

  const max_score: HuntFinding | null = bestScore
    ? {
        kind: "max_score",
        mode,
        seed: bestScore.seed,
        steps: bestScore.steps,
        score: bestScore.score,
        winners: bestScore.winners,
        actions: bestScore.actions,
        trace_file: `traces/hunt-max-score-s${bestScore.seed}.json`,
        message: `Max score ${bestScore.score} in ${bestScore.steps} steps (mode=${mode}, seed=${bestScore.seed}).`,
      }
    : null;

  const cycle: HuntFinding | null = bestCycle
    ? {
        kind: "cycle",
        mode,
        seed: bestCycle.seed,
        steps: bestCycle.cycle.endStep,
        cycle_fingerprint: bestCycle.cycle.fingerprint,
        cycle_start_step: bestCycle.cycle.startStep,
        cycle_end_step: bestCycle.cycle.endStep,
        actions: bestCycle.cycle.actions,
        trace_file: `traces/hunt-cycle-s${bestCycle.seed}.json`,
        message: `State cycle detected: fingerprint repeated at step ${bestCycle.cycle.startStep} -> ${bestCycle.cycle.endStep} (loop len ${
          bestCycle.cycle.endStep - bestCycle.cycle.startStep
        }, seed=${bestCycle.seed}).`,
      }
    : null;

  let totalOfferings = 0;
  for (const c of actionCounts.values()) totalOfferings += c;
  const sortedActions = [...actionCounts.entries()].sort((a, b) => a[1] - b[1]);
  const rareActions = sortedActions
    .filter(([, count]) => totalOfferings > 0 && count / totalOfferings < 0.02)
    .slice(0, 8)
    .map(([label, count]) => ({
      label,
      count,
      rate: round4(count / totalOfferings),
    }));

  return {
    elapsed_ms: elapsedMs,
    episodes_evaluated: episodesEvaluated,
    fastest_win,
    max_score,
    cycle,
    unseen_actions: {
      total_distinct_seen: actionCounts.size,
      sampled_labels: [...actionCounts.keys()].slice(0, 20),
      rare_actions: rareActions,
      note: "Observed legal action labels across hunted episodes; compare against your full card/action catalog to spot dead/unreachable content.",
    },
  };
}
