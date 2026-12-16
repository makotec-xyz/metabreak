import type {
  CheckReport,
  ExactDecision,
  FailureKind,
  FailureRecord,
  PortableAdapter,
  SeatTelemetry,
} from "./adapter.js";
import { type EpisodeExecutor, LocalEpisodeExecutor } from "./executor.js";
import type { EpisodeExecutionResult, EpisodeRequest } from "./protocol.js";
import { mixSeed } from "./rng.js";
import { mean, percentile, round2, round4, wilson95 } from "./stats.js";

export interface CheckOptions {
  adapterPath: string;
  maxGames?: number;
  maxSeconds?: number;
  maxSteps?: number;
  seedStart?: number;
  determinismChecks?: number;
  maxStoredFailures?: number;
  batchSize?: number;
}

function asExecutor(target: EpisodeExecutor | PortableAdapter): {
  executor: EpisodeExecutor;
  owned: boolean;
} {
  if ("execute" in target && typeof target.execute === "function") {
    return { executor: target, owned: false };
  }
  return { executor: new LocalEpisodeExecutor(target as PortableAdapter), owned: true };
}

async function runOne(
  executor: EpisodeExecutor,
  req: EpisodeRequest
): Promise<EpisodeExecutionResult> {
  for await (const res of executor.execute([req])) {
    return res;
  }
  throw new Error(`Executor returned no result for request ${req.request_id}.`);
}

function outcomesEqual(
  a: EpisodeExecutionResult["outcome"],
  b: EpisodeExecutionResult["outcome"]
): boolean {
  if (a === null && b === null) return true;
  if (a === null || b === null) return false;
  if (a.scores.length !== b.scores.length) return false;
  for (let i = 0; i < a.scores.length; i++) {
    if (a.scores[i] !== b.scores[i]) return false;
  }
  const wa = a.winners ?? [];
  const wb = b.winners ?? [];
  if (wa.length !== wb.length) return false;
  for (let i = 0; i < wa.length; i++) {
    if (wa[i] !== wb[i]) return false;
  }
  return true;
}

function transcriptsMatchCanonical(
  a: EpisodeExecutionResult,
  b: EpisodeExecutionResult
): { ok: boolean; mismatchStep: number; reason: string } {
  if (a.status !== b.status) {
    return {
      ok: false,
      mismatchStep: Math.min(a.steps, b.steps),
      reason: `status diverged (${a.status} vs ${b.status})`,
    };
  }
  if (a.initial_canonical_state !== b.initial_canonical_state) {
    return {
      ok: false,
      mismatchStep: 0,
      reason: `initial canonical state diverged (${a.initial_canonical_state} vs ${b.initial_canonical_state})`,
    };
  }
  const ta = a.transcript ?? [];
  const tb = b.transcript ?? [];
  const len = Math.min(ta.length, tb.length);
  for (let i = 0; i < len; i++) {
    if (ta[i].canonical_state !== tb[i].canonical_state || ta[i].actor !== tb[i].actor) {
      return {
        ok: false,
        mismatchStep: ta[i].step,
        reason: `canonical state diverged at step ${ta[i].step}`,
      };
    }
  }
  if (ta.length !== tb.length) {
    return {
      ok: false,
      mismatchStep: len,
      reason: `transcript length diverged (${ta.length} vs ${tb.length})`,
    };
  }
  if (a.final_canonical_state !== b.final_canonical_state) {
    return {
      ok: false,
      mismatchStep: a.steps,
      reason: `final canonical state diverged`,
    };
  }
  if (!outcomesEqual(a.outcome, b.outcome)) {
    return {
      ok: false,
      mismatchStep: a.steps,
      reason: `terminal outcome diverged (${JSON.stringify(a.outcome)} vs ${JSON.stringify(
        b.outcome
      )})`,
    };
  }
  return { ok: true, mismatchStep: -1, reason: "" };
}

/**
 * Shrinks a failing ExactDecision trace using K=1 requests on a warm persistent executor.
 * Enforces STABLE FAILURE SIGNATURE so an unrelated exception can never replace the original bug.
 */
async function shrinkFailureTrace(
  executor: EpisodeExecutor,
  seed: number,
  decisions: readonly ExactDecision[],
  targetKind: FailureKind,
  targetSignature: string,
  maxSteps: number
): Promise<ExactDecision[]> {
  if (
    targetKind === "stall_limit" ||
    targetKind === "non_deterministic" ||
    targetKind === "protocol_error" ||
    decisions.length <= 1
  ) {
    return [...decisions];
  }

  let best = [...decisions];
  let chunkSize = Math.max(1, Math.floor(best.length / 2));
  let attempts = 0;
  const maxAttempts = 48;

  while (chunkSize >= 1 && best.length > 1 && attempts < maxAttempts) {
    let improved = false;
    for (let start = 0; start < best.length && attempts < maxAttempts; start += chunkSize) {
      const candidate = best.slice(0, start).concat(best.slice(start + chunkSize));
      if (candidate.length === 0) continue;
      attempts++;
      const res = await runOne(executor, {
        request_id: `shrink-${seed}-${attempts}`,
        seed,
        max_steps: maxSteps,
        policy_mode: "exact_decisions",
        evidence_level: "witness",
        decisions: candidate,
      });
      if (
        res.status === "failure" &&
        res.failure &&
        res.failure.kind === targetKind &&
        res.failure.signature === targetSignature &&
        (res.decisions?.length ?? candidate.length) < best.length
      ) {
        best = res.decisions ? [...res.decisions] : candidate;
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

export async function runCheck(
  target: EpisodeExecutor | PortableAdapter,
  options: CheckOptions
): Promise<CheckReport> {
  const { executor, owned } = asExecutor(target);
  const caps = executor.capabilities();

  const maxGames = options.maxGames ?? 500;
  const maxSeconds = options.maxSeconds ?? 5;
  const maxSteps = options.maxSteps ?? 200;
  const seedStart = options.seedStart ?? 1;
  const determinismChecks = options.determinismChecks ?? 10;
  const maxStoredFailures = options.maxStoredFailures ?? 10;
  // Adaptive batch size for check: 32..256 (clamped to remaining games)
  const batchSize = Math.max(1, Math.min(256, options.batchSize ?? 64));

  const t0 = performance.now();
  const deadline = t0 + maxSeconds * 1000;

  let gamesCompleted = 0;
  let totalSteps = 0;
  let totalFailures = 0;
  let stallCount = 0;
  let detChecked = 0;
  let detMismatches = 0;
  const stepCounts: number[] = [];

  const seatWins = new Array<number>(caps.players).fill(0);
  const seatTies = new Array<number>(caps.players).fill(0);
  const seatLosses = new Array<number>(caps.players).fill(0);
  let decidedGames = 0;

  const failures: FailureRecord[] = [];
  const seenKinds = new Set<FailureKind>();
  const storedKindCounts = new Map<FailureKind, number>();

  try {
    let cursor = 0;
    while (cursor < maxGames) {
      if (cursor > 0 && performance.now() >= deadline) break;
      const curBatchSize = Math.min(batchSize, maxGames - cursor);
      const requests: EpisodeRequest[] = [];

      for (let j = 0; j < curBatchSize; j++) {
        const idx = cursor + j;
        const seed = seedStart + idx;
        const wantDet = detChecked + j < determinismChecks;
        requests.push({
          request_id: `chk-${idx}`,
          seed,
          max_steps: maxSteps,
          policy_mode: "random",
          evidence_level: wantDet ? "transcript" : "witness",
          rng_seed: mixSeed(seed, 0x9e3779b9),
        });
      }

      const batchResults: EpisodeExecutionResult[] = [];
      for await (const res of executor.execute(requests)) {
        batchResults.push(res);
      }

      for (const ep of batchResults) {
        gamesCompleted++;
        totalSteps += ep.steps;
        stepCounts.push(ep.steps);

        // Run determinism check on first N games that completed at least reset (including stalls!)
        const canDetCheck =
          detChecked < determinismChecks &&
          !(ep.status === "failure" && ep.failure?.step === 0 && ep.failure.kind === "exception");

        if (canDetCheck && ep.decisions) {
          detChecked++;
          const replayRes = await runOne(executor, {
            request_id: `det-${ep.seed}`,
            seed: ep.seed,
            max_steps: maxSteps,
            policy_mode: "exact_decisions",
            evidence_level: "transcript",
            decisions: ep.decisions,
          });

          const cmp = transcriptsMatchCanonical(ep, replayRes);
          if (!cmp.ok) {
            detMismatches++;
            totalFailures++;
            seenKinds.add("non_deterministic");
            const stored = (storedKindCounts.get("non_deterministic") ?? 0) + 1;
            storedKindCounts.set("non_deterministic", stored);
            if (failures.length < maxStoredFailures && stored <= 3) {
              const id = `fail-non_deterministic-s${ep.seed}`;
              failures.push({
                id,
                kind: "non_deterministic",
                signature: `non_deterministic|step|${cmp.reason.replace(/\d+/g, "#")}`,
                message: `Determinism mismatch on seed=${ep.seed} at step ${cmp.mismatchStep}: ${cmp.reason}.`,
                seed: ep.seed,
                original_steps: ep.decisions.length,
                shrunk_steps: ep.decisions.length,
                decisions: ep.decisions,
                trace_file: `traces/${id}.json`,
              });
            }
          }
        }

        if (ep.status === "failure" && ep.failure) {
          totalFailures++;
          if (ep.failure.kind === "stall_limit") stallCount++;
          seenKinds.add(ep.failure.kind);
          const stored = (storedKindCounts.get(ep.failure.kind) ?? 0) + 1;
          storedKindCounts.set(ep.failure.kind, stored);

          if (failures.length < maxStoredFailures && stored <= 3) {
            const origDecisions = ep.decisions ?? [];
            const shrunk = await shrinkFailureTrace(
              executor,
              ep.seed,
              origDecisions,
              ep.failure.kind,
              ep.failure.signature,
              maxSteps
            );
            const id = `fail-${ep.failure.kind}-s${ep.seed}`;
            failures.push({
              id,
              kind: ep.failure.kind,
              signature: ep.failure.signature,
              message: ep.failure.message,
              seed: ep.seed,
              original_steps: origDecisions.length,
              shrunk_steps: shrunk.length,
              decisions: shrunk,
              trace_file: `traces/${id}.json`,
            });
          }
          continue;
        }

        if (ep.status === "terminal" && ep.outcome) {
          decidedGames++;
          const winners = ep.winners;
          if (caps.players === 1) {
            if (winners.includes(0)) seatWins[0]++;
            else seatLosses[0]++;
          } else if (winners.length === 1) {
            const w = winners[0];
            for (let s = 0; s < caps.players; s++) {
              if (s === w) seatWins[s]++;
              else seatLosses[s]++;
            }
          } else if (winners.length > 1) {
            const winSet = new Set(winners);
            for (let s = 0; s < caps.players; s++) {
              if (winSet.has(s)) seatTies[s]++;
              else seatLosses[s]++;
            }
          } else {
            for (let s = 0; s < caps.players; s++) {
              seatTies[s]++;
            }
          }
        }
      }

      cursor += curBatchSize;
    }
  } finally {
    if (owned) await executor.close();
  }

  const elapsedMs = Math.max(0.1, performance.now() - t0);
  const stepsPerSec = Math.round((totalSteps / elapsedMs) * 1000);

  const seatTelemetry: SeatTelemetry[] = [];
  for (let s = 0; s < caps.players; s++) {
    const ci = wilson95(seatWins[s], decidedGames);
    seatTelemetry.push({
      seat: s,
      wins: seatWins[s],
      ties: seatTies[s],
      losses: seatLosses[s],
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
    game: caps.name,
    adapter_path: options.adapterPath,
    players: caps.players,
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
      failure_count: totalFailures,
      stored_failures: failures.length,
      unique_failure_kinds: seenKinds.size,
      stall_count: stallCount,
      stall_rate: gamesCompleted > 0 ? round4(stallCount / gamesCompleted) : 0,
      avg_steps: round2(mean(stepCounts)),
      p95_steps: round2(percentile(stepCounts, 95)),
      breaks_hunted: 0,
    },
    determinism: {
      checked_games: detChecked,
      passed: detChecked > 0 && detMismatches === 0,
      mismatches: detMismatches,
    },
    telemetry_disclaimer: "random-play telemetry — not a strategic balance verdict",
    seat_telemetry: seatTelemetry,
    failures,
    hunt: null,
  };
}
