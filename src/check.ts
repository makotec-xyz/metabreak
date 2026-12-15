import {
  type CheckReport,
  type FailureKind,
  type FailureRecord,
  type MetabreakAdapter,
  type Outcome,
  type SeatTelemetry,
  applyStep,
} from "./adapter.js";
import { SeededRng } from "./rng.js";
import { mean, percentile, round2, wilson95 } from "./stats.js";

export interface CheckOptions {
  adapterPath: string;
  maxGames?: number;
  maxSeconds?: number;
  maxSteps?: number;
  seedStart?: number;
  determinismChecks?: number;
  maxStoredFailures?: number;
}

interface EpisodeResult {
  seed: number;
  actions: number[];
  fingerprints: string[];
  steps: number;
  outcome: Outcome | null;
  failure?: {
    kind: FailureKind;
    message: string;
  };
}

export function validateOutcome(outcome: Outcome | null, players: number): string | null {
  if (!outcome || typeof outcome !== "object") {
    return "Terminal state (actor === null) returned null/invalid outcome.";
  }
  if (!Array.isArray(outcome.scores) || outcome.scores.length !== players) {
    return `Outcome scores must be an array of length ${players}, got ${
      Array.isArray(outcome.scores) ? outcome.scores.length : typeof outcome.scores
    }.`;
  }
  for (let i = 0; i < players; i++) {
    if (typeof outcome.scores[i] !== "number" || !Number.isFinite(outcome.scores[i])) {
      return `Outcome scores[${i}] is not a finite number: ${String(outcome.scores[i])}.`;
    }
  }
  if (outcome.winners !== undefined) {
    if (!Array.isArray(outcome.winners)) {
      return "Outcome winners must be an array of seat indices when provided.";
    }
    for (const w of outcome.winners) {
      if (typeof w !== "number" || !Number.isInteger(w) || w < 0 || w >= players) {
        return `Outcome winner index out of bounds [0..${players - 1}]: ${String(w)}.`;
      }
    }
  }
  return null;
}

export function deriveWinners(outcome: Outcome, players: number): number[] {
  if (outcome.winners !== undefined) {
    return outcome.winners;
  }
  if (players === 1) {
    return outcome.scores[0] > 0 ? [0] : [];
  }
  let best = -Infinity;
  for (const s of outcome.scores) {
    if (s > best) best = s;
  }
  const winners: number[] = [];
  for (let i = 0; i < players; i++) {
    if (outcome.scores[i] === best) winners.push(i);
  }
  return winners;
}

function runEpisode<S, A>(
  adapter: MetabreakAdapter<S, A>,
  seed: number,
  maxSteps: number,
  recordFingerprints: boolean,
  fixedActions?: readonly number[]
): EpisodeResult {
  const rng = new SeededRng(seed ^ 0x9e3779b9);
  const actions: number[] = [];
  const fingerprints: string[] = [];

  let state: S;
  try {
    state = adapter.reset(seed);
    if (recordFingerprints) {
      fingerprints.push(String(adapter.fingerprint(state)));
    }
  } catch (err) {
    return {
      seed,
      actions,
      fingerprints,
      steps: 0,
      outcome: null,
      failure: {
        kind: "exception",
        message: `reset(${seed}) threw: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }

  for (let step = 0; step < maxSteps; step++) {
    let active: number | null;
    try {
      active = adapter.actor(state);
    } catch (err) {
      return {
        seed,
        actions,
        fingerprints,
        steps: step,
        outcome: null,
        failure: {
          kind: "exception",
          message: `actor() threw at step ${step}: ${err instanceof Error ? err.message : String(err)}`,
        },
      };
    }

    if (active === null) {
      try {
        const out = adapter.outcome(state);
        const errMsg = validateOutcome(out, adapter.players);
        if (errMsg) {
          return {
            seed,
            actions,
            fingerprints,
            steps: step,
            outcome: null,
            failure: { kind: "invalid_outcome", message: errMsg },
          };
        }
        return { seed, actions, fingerprints, steps: step, outcome: out };
      } catch (err) {
        return {
          seed,
          actions,
          fingerprints,
          steps: step,
          outcome: null,
          failure: {
            kind: "exception",
            message: `outcome() threw at step ${step}: ${err instanceof Error ? err.message : String(err)}`,
          },
        };
      }
    }

    if (typeof active !== "number" || !Number.isInteger(active) || active < 0 || active >= adapter.players) {
      return {
        seed,
        actions,
        fingerprints,
        steps: step,
        outcome: null,
        failure: {
          kind: "invalid_actor",
          message: `actor() returned invalid seat ${String(active)} at step ${step} (expected 0..${adapter.players - 1} or null).`,
        },
      };
    }

    let legalActions: readonly A[];
    try {
      legalActions = adapter.legal(state);
    } catch (err) {
      return {
        seed,
        actions,
        fingerprints,
        steps: step,
        outcome: null,
        failure: {
          kind: "exception",
          message: `legal() threw at step ${step}: ${err instanceof Error ? err.message : String(err)}`,
        },
      };
    }

    if (!Array.isArray(legalActions) || legalActions.length === 0) {
      return {
        seed,
        actions,
        fingerprints,
        steps: step,
        outcome: null,
        failure: {
          kind: "empty_legal_non_terminal",
          message: `legal() returned empty array at step ${step} while actor=${active} (non-terminal).`,
        },
      };
    }

    let idx: number;
    if (fixedActions !== undefined) {
      if (step >= fixedActions.length) {
        return { seed, actions, fingerprints, steps: step, outcome: null };
      }
      idx = fixedActions[step] % legalActions.length;
    } else {
      idx = rng.int(legalActions.length);
    }
    actions.push(idx);

    try {
      state = applyStep(adapter, state, legalActions[idx]);
      if (recordFingerprints) {
        fingerprints.push(String(adapter.fingerprint(state)));
      }
    } catch (err) {
      return {
        seed,
        actions,
        fingerprints,
        steps: step + 1,
        outcome: null,
        failure: {
          kind: "exception",
          message: `step() threw at step ${step} (action index ${idx}): ${
            err instanceof Error ? err.message : String(err)
          }`,
        },
      };
    }
  }

  // Reached maxSteps — check if terminal on final step
  try {
    const active = adapter.actor(state);
    if (active === null) {
      const out = adapter.outcome(state);
      const errMsg = validateOutcome(out, adapter.players);
      if (errMsg) {
        return {
          seed,
          actions,
          fingerprints,
          steps: maxSteps,
          outcome: null,
          failure: { kind: "invalid_outcome", message: errMsg },
        };
      }
      return { seed, actions, fingerprints, steps: maxSteps, outcome: out };
    }
  } catch (err) {
    return {
      seed,
      actions,
      fingerprints,
      steps: maxSteps,
      outcome: null,
      failure: {
        kind: "exception",
        message: `final check threw at step ${maxSteps}: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }

  return {
    seed,
    actions,
    fingerprints,
    steps: maxSteps,
    outcome: null,
    failure: {
      kind: "stall_limit",
      message: `Game exceeded max_steps=${maxSteps} without reaching terminal state.`,
    },
  };
}

function shrinkFailureTrace<S, A>(
  adapter: MetabreakAdapter<S, A>,
  seed: number,
  actions: readonly number[],
  targetKind: FailureKind,
  maxSteps: number
): number[] {
  if (targetKind === "stall_limit" || targetKind === "non_deterministic" || actions.length <= 1) {
    return [...actions];
  }

  let best = [...actions];
  // 1. Try binary-like chunk removal from front/middle
  let chunkSize = Math.max(1, Math.floor(best.length / 2));
  let attempts = 0;
  const maxAttempts = 64;

  while (chunkSize >= 1 && best.length > 1 && attempts < maxAttempts) {
    let improved = false;
    for (let start = 0; start < best.length && attempts < maxAttempts; start += chunkSize) {
      const candidate = best.slice(0, start).concat(best.slice(start + chunkSize));
      if (candidate.length === 0) continue;
      attempts++;
      const res = runEpisode(adapter, seed, maxSteps, false, candidate);
      if (res.failure && res.failure.kind === targetKind) {
        best = res.actions;
        improved = true;
        break;
      }
    }
    if (!improved) {
      chunkSize = Math.floor(chunkSize / 2);
    }
  }
  return best;
}

export function runCheck<S, A>(
  adapter: MetabreakAdapter<S, A>,
  options: CheckOptions
): CheckReport {
  const maxGames = options.maxGames ?? 500;
  const maxSeconds = options.maxSeconds ?? 5;
  const maxSteps = options.maxSteps ?? 200;
  const seedStart = options.seedStart ?? 1;
  const determinismChecks = options.determinismChecks ?? 10;
  const maxStoredFailures = options.maxStoredFailures ?? 10;

  const t0 = performance.now();
  const deadline = t0 + maxSeconds * 1000;

  let gamesCompleted = 0;
  let totalSteps = 0;
  let stallCount = 0;
  let detChecked = 0;
  let detMismatches = 0;
  const stepCounts: number[] = [];

  const seatWins = new Array<number>(adapter.players).fill(0);
  let decidedGames = 0;

  const failures: FailureRecord[] = [];
  const seenKinds = new Set<FailureKind>();
  const failureKindCounts = new Map<FailureKind, number>();

  for (let i = 0; i < maxGames; i++) {
    if (i > 0 && performance.now() >= deadline) break;
    const seed = seedStart + i;
    const checkDet = detChecked < determinismChecks;

    const ep = runEpisode(adapter, seed, maxSteps, checkDet);
    gamesCompleted++;
    totalSteps += ep.steps;
    stepCounts.push(ep.steps);

    if (ep.failure) {
      if (ep.failure.kind === "stall_limit") stallCount++;
      seenKinds.add(ep.failure.kind);
      const count = (failureKindCounts.get(ep.failure.kind) ?? 0) + 1;
      failureKindCounts.set(ep.failure.kind, count);

      if (failures.length < maxStoredFailures && count <= 3) {
        const shrunk = shrinkFailureTrace(adapter, seed, ep.actions, ep.failure.kind, maxSteps);
        const id = `fail-${ep.failure.kind}-s${seed}`;
        failures.push({
          id,
          kind: ep.failure.kind,
          message: ep.failure.message,
          seed,
          original_steps: ep.actions.length,
          shrunk_steps: shrunk.length,
          actions: shrunk,
          trace_file: `traces/${id}.json`,
        });
      }
      continue;
    }

    if (checkDet) {
      detChecked++;
      const ep2 = runEpisode(adapter, seed, maxSteps, true, ep.actions);
      const sameLength = ep2.fingerprints.length === ep.fingerprints.length;
      let mismatchStep = -1;
      if (sameLength) {
        for (let k = 0; k < ep.fingerprints.length; k++) {
          if (ep.fingerprints[k] !== ep2.fingerprints[k]) {
            mismatchStep = k;
            break;
          }
        }
      } else {
        mismatchStep = Math.min(ep.fingerprints.length, ep2.fingerprints.length);
      }

      if (mismatchStep >= 0 || ep2.failure) {
        detMismatches++;
        seenKinds.add("non_deterministic");
        if (failures.length < maxStoredFailures) {
          const id = `fail-non_deterministic-s${seed}`;
          failures.push({
            id,
            kind: "non_deterministic",
            message: `Fingerprint mismatch on deterministic replay at step ${mismatchStep} (seed=${seed}).`,
            seed,
            original_steps: ep.actions.length,
            shrunk_steps: ep.actions.length,
            actions: ep.actions,
            trace_file: `traces/${id}.json`,
          });
        }
      }
    }

    if (ep.outcome) {
      const winners = deriveWinners(ep.outcome, adapter.players);
      decidedGames++;
      if (winners.length > 0) {
        const share = 1 / winners.length;
        for (const w of winners) {
          seatWins[w] += share;
        }
      }
    }
  }

  const elapsedMs = Math.max(0.1, performance.now() - t0);
  const stepsPerSec = Math.round((totalSteps / elapsedMs) * 1000);

  const seatTelemetry: SeatTelemetry[] = [];
  for (let s = 0; s < adapter.players; s++) {
    const ci = wilson95(seatWins[s], decidedGames);
    seatTelemetry.push({
      seat: s,
      wins: round2(seatWins[s]),
      decided_games: decidedGames,
      win_rate: ci.rate,
      ci_95: [ci.low, ci.high],
      ci_method: "wilson_95",
      insufficient_evidence: ci.insufficient_evidence,
    });
  }

  return {
    schema_version: "check-report.v1",
    generated_at: new Date().toISOString(),
    game: adapter.name,
    adapter_path: options.adapterPath,
    players: adapter.players,
    budget: {
      max_games: maxGames,
      max_seconds: maxSeconds,
      max_steps: maxSteps,
      seed_start: seedStart,
    },
    summary: {
      games_completed: gamesCompleted,
      total_steps: totalSteps,
      elapsed_ms: round2(elapsedMs),
      steps_per_sec: stepsPerSec,
      failure_count: failures.length,
      unique_failure_kinds: seenKinds.size,
      stall_count: stallCount,
      avg_steps: round2(mean(stepCounts)),
      p95_steps: round2(percentile(stepCounts, 95)),
      breaks_hunted: 0,
    },
    determinism: {
      checked_games: detChecked,
      passed: detMismatches === 0,
      mismatches: detMismatches,
    },
    telemetry_disclaimer: "random-play telemetry — not a strategic balance verdict",
    seat_telemetry: seatTelemetry,
    failures,
    hunt: null,
  };
}
