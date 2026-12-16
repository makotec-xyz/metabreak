import type {
  ExactDecision,
  HuntFinding,
  HuntModeLabel,
  HuntReport,
  PortableAdapter,
} from "./adapter.js";
import { type EpisodeExecutor, LocalEpisodeExecutor } from "./executor.js";
import type { EpisodeExecutionResult, EpisodeRequest } from "./protocol.js";
import { SeededRng, mixSeed } from "./rng.js";
import { round2, round4 } from "./stats.js";

export interface HuntOptions {
  maxSeconds?: number;
  maxSteps?: number;
  seedStart?: number;
  generationSize?: number;
  maxEpisodes?: number;
  multiplayerMode?: "vs_random" | "cooperative_bound";
}

interface EliteCandidate {
  seed: number;
  genome: number[];
  decisions: ExactDecision[];
  steps: number;
  won: boolean;
  score: number | null;
  winners: number[];
}

function mutateGenome(base: readonly number[], rng: SeededRng): number[] {
  if (base.length === 0) return [];
  const roll = rng.next();
  if (roll < 0.4) {
    const cut = rng.int(base.length);
    return base.slice(0, cut);
  }
  if (roll < 0.75) {
    const next = [...base];
    const edits = rng.next() < 0.5 ? 1 : 2;
    for (let e = 0; e < edits; e++) {
      const pos = rng.int(next.length);
      next[pos] = rng.int(64);
    }
    return next;
  }
  const del = rng.int(base.length);
  return base.slice(0, del).concat(base.slice(del + 1));
}

/**
 * Generational deterministic hunt:
 *   freeze elite pool -> generate G candidates with independent avalanche seeds ->
 *   evaluate batch via EpisodeExecutor -> sort by candidate slot -> update elites.
 */
export async function runHunt(
  target: EpisodeExecutor | PortableAdapter,
  options: HuntOptions = {}
): Promise<HuntReport> {
  const owned = !("execute" in target && typeof target.execute === "function");
  const executor: EpisodeExecutor = owned
    ? new LocalEpisodeExecutor(target as PortableAdapter)
    : (target as EpisodeExecutor);

  const caps = executor.capabilities();
  const maxSeconds = options.maxSeconds ?? 3;
  const maxSteps = options.maxSteps ?? 120;
  const seedStart = options.seedStart ?? 1;
  const genSize = Math.max(4, Math.min(16, options.generationSize ?? 16));
  const maxEpisodes = Math.max(1, options.maxEpisodes ?? 12000);
  const minEpisodes = Math.min(48, maxEpisodes);
  const mode: HuntModeLabel =
    caps.players === 1 ? "solo" : options.multiplayerMode ?? "vs_random";

  const t0 = performance.now();
  const deadline = t0 + maxSeconds * 1000;

  let episodesEvaluated = 0;
  let generations = 0;
  const offeredCounts = new Map<string, number>();
  const selectedCounts = new Map<string, number>();

  let bestWin: EliteCandidate | null = null;
  let bestScore: EliteCandidate | null = null;
  let bestCycle: {
    seed: number;
    cycle_key: string;
    start_step: number;
    end_step: number;
    decisions: ExactDecision[];
  } | null = null;

  const elites: EliteCandidate[] = [];
  let nextFreshSeed = seedStart;

  try {
    while (episodesEvaluated < minEpisodes || performance.now() < deadline) {
      if (episodesEvaluated >= maxEpisodes) break;

      const curGenSize = Math.min(genSize, maxEpisodes - episodesEvaluated);
      const frozenElites = [...elites];
      const requests: EpisodeRequest[] = [];
      const genIndex = generations;

      for (let slot = 0; slot < curGenSize; slot++) {
        const slotRng = new SeededRng(mixSeed(seedStart, genIndex * 1009 + slot + 17));
        let seed: number;
        let genome: number[] = [];

        if (frozenElites.length > 0 && slotRng.next() < 0.65) {
          const parent = frozenElites[slotRng.int(frozenElites.length)];
          seed = parent.seed;
          genome = mutateGenome(parent.genome, slotRng);
        } else {
          seed = nextFreshSeed++;
          genome = [];
        }

        // P1-5 fix: independent avalanche salt guarantees distinct Gen-0 RNG seeds!
        const epRngSeed = mixSeed(seed, mixSeed(genIndex + 1, slot * 7919 + 104729));

        requests.push({
          request_id: `g${genIndex}-s${String(slot).padStart(2, "0")}`,
          seed,
          max_steps: maxSteps,
          policy_mode: "genome",
          evidence_level: "witness",
          rng_seed: epRngSeed,
          opp_rng_seed: mixSeed(seed, 0x517cc1b7),
          hunt_mode: mode,
          genome,
          collect_action_counts: true,
          detect_cycles: true,
        });
      }

      const results: EpisodeExecutionResult[] = [];
      for await (const res of executor.execute(requests)) {
        results.push(res);
      }
      results.sort((a, b) => a.request_id.localeCompare(b.request_id));

      generations++;
      for (const res of results) {
        episodesEvaluated++;

        if (res.offered_counts) {
          for (const [k, v] of Object.entries(res.offered_counts)) {
            offeredCounts.set(k, (offeredCounts.get(k) ?? 0) + v);
          }
        }
        if (res.selected_counts) {
          for (const [k, v] of Object.entries(res.selected_counts)) {
            selectedCounts.set(k, (selectedCounts.get(k) ?? 0) + v);
          }
        }

        const decisions = res.decisions ?? [];
        const genome = res.controlled_genome ?? [];

        if (res.status === "terminal" && res.outcome) {
          // Strict unambiguous win for seat 0 (tied [0,1] does not count as fastest_win!)
          const won = res.winners.length === 1 && res.winners[0] === 0;
          const score = Number.isFinite(res.outcome.scores[0]) ? res.outcome.scores[0] : null;
          const cand: EliteCandidate = {
            seed: res.seed,
            genome,
            decisions,
            steps: res.steps,
            won,
            score,
            winners: res.winners,
          };

          if (won && (!bestWin || cand.steps < bestWin.steps)) {
            bestWin = cand;
            elites.push(cand);
          }
          if (score !== null && (!bestScore || bestScore.score === null || score > bestScore.score)) {
            bestScore = cand;
            elites.push(cand);
          }
        }

        if (res.cycle) {
          const c = res.cycle;
          const loopLen = c.end_step - c.start_step;
          const bestLen = bestCycle ? bestCycle.end_step - bestCycle.start_step : Infinity;
          if (
            !bestCycle ||
            c.end_step < bestCycle.end_step ||
            (c.end_step === bestCycle.end_step && loopLen < bestLen)
          ) {
            bestCycle = {
              seed: res.seed,
              cycle_key: c.cycle_key,
              start_step: c.start_step,
              end_step: c.end_step,
              decisions: c.decisions,
            };
            elites.push({
              seed: res.seed,
              genome: genome.slice(0, c.end_step),
              decisions: c.decisions,
              steps: c.end_step,
              won: false,
              score: null,
              winners: [],
            });
          }
        }
      }

      if (elites.length > 24) {
        elites.splice(0, elites.length - 24);
      }
    }
  } finally {
    if (owned) await executor.close();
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
        decisions: bestWin.decisions,
        trace_file: `traces/hunt-fastest-win-s${bestWin.seed}.json`,
        message: `Win in ${bestWin.steps} steps (mode=${mode}, seed=${bestWin.seed}, score=${
          bestWin.score ?? "n/a"
        }).`,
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
        decisions: bestScore.decisions,
        trace_file: `traces/hunt-max-score-s${bestScore.seed}.json`,
        message: `Max score ${bestScore.score ?? "n/a"} in ${bestScore.steps} steps (mode=${mode}, seed=${bestScore.seed}).`,
      }
    : null;

  const cycle: HuntFinding | null = bestCycle
    ? {
        kind: "cycle",
        mode,
        seed: bestCycle.seed,
        steps: bestCycle.end_step,
        cycle_key: bestCycle.cycle_key,
        cycle_start_step: bestCycle.start_step,
        cycle_end_step: bestCycle.end_step,
        decisions: bestCycle.decisions,
        trace_file: `traces/hunt-cycle-s${bestCycle.seed}.json`,
        message: `State cycle detected: cycleKey repeated at step ${bestCycle.start_step} -> ${bestCycle.end_step} (loop len ${
          bestCycle.end_step - bestCycle.start_step
        }, seed=${bestCycle.seed}).`,
      }
    : null;

  let totalOffered = 0;
  for (const v of offeredCounts.values()) totalOffered += v;
  const neverSelected = [...offeredCounts.keys()].filter((k) => !selectedCounts.has(k));
  const neverOfferedFromCatalog = caps.action_catalog
    ? caps.action_catalog.filter((k) => !offeredCounts.has(k))
    : null;

  const rareOffered = [...offeredCounts.entries()]
    .sort((a, b) => a[1] - b[1])
    .filter(([, c]) => totalOffered > 0 && c / totalOffered < 0.02)
    .slice(0, 8)
    .map(([key, offered]) => ({
      key,
      offered,
      selected: selectedCounts.get(key) ?? 0,
      offer_rate: round4(offered / totalOffered),
    }));

  return {
    elapsed_ms: elapsedMs,
    episodes_evaluated: episodesEvaluated,
    generations,
    fastest_win,
    max_score,
    cycle,
    action_coverage: {
      total_distinct_offered: offeredCounts.size,
      total_distinct_selected: selectedCounts.size,
      never_selected: neverSelected.slice(0, 20),
      never_offered_from_catalog: neverOfferedFromCatalog,
      rare_offered: rareOffered,
      note:
        neverOfferedFromCatalog !== null
          ? "Compared observed offered/selected actions against declared actionCatalog()."
          : "Observed offered/selected legal action keys (implement actionCatalog() to detect truly never-offered actions).",
    },
  };
}
