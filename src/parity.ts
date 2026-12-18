import type { ExactDecision, PortableAdapter, RandomnessMode } from "./adapter.js";
import { type EpisodeExecutor, LocalEpisodeExecutor } from "./executor.js";
import { type EpisodeExecutionResult, ProtocolError, type StepEvidence } from "./protocol.js";
import { mixSeed } from "./rng.js";
import { round2 } from "./stats.js";
import { realNowIso } from "./time.js";

const SUPPORTED_PARITY_RANDOMNESS = new Set<RandomnessMode>(["deterministic", "seeded"]);

export type ParityDivergenceCategory =
  | "initial_state_mismatch"
  | "actor_mismatch"
  | "legal_set_mismatch"
  | "chosen_key_mismatch"
  | "step_state_mismatch"
  | "transcript_length_mismatch"
  | "decision_rejected"
  | "failure_mismatch"
  | "outcome_mismatch"
  | "status_mismatch";

export interface ParityDivergence {
  seed: number;
  category: ParityDivergenceCategory;
  divergence_step: number;
  message: string;
  original_steps: number;
  shrunk_steps: number;
  decisions: ExactDecision[];
  auth_detail: unknown;
  accel_detail: unknown;
}

export interface ParityReport {
  schema_version: "parity-report.v1";
  generated_at: string;
  authoritative_game: string;
  accelerator_game: string;
  players: number;
  randomness_auth: string;
  randomness_accel: string;
  games_checked: number;
  total_steps_checked: number;
  elapsed_ms: number;
  passed: boolean;
  divergences: ParityDivergence[];
}

export interface ParityOptions {
  maxGames?: number;
  maxSteps?: number;
  seedStart?: number;
  batchSize?: number;
  maxDivergences?: number;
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

function arraysEqualStr(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function arraysEqualNum(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

interface RawComparison {
  category: ParityDivergenceCategory;
  step: number;
  message: string;
  auth_detail: unknown;
  accel_detail: unknown;
}

/**
 * P0-3 fix: compares FULL canonical evidence — initial state, every step's actor,
 * canonicalState, sorted legal key set, chosen semantic key, transcript length,
 * executed step count, status, failure identity (kind + signature), derived winners,
 * and terminal scores. Rejects missing required evidence.
 */
function compareCanonicalEpisodes(
  auth: EpisodeExecutionResult,
  accel: EpisodeExecutionResult
): RawComparison | null {
  if (
    auth.initial_canonical_state !== accel.initial_canonical_state
  ) {
    return {
      category: "initial_state_mismatch",
      step: 0,
      message: "Initial canonicalState diverged after reset(seed).",
      auth_detail: auth.initial_canonical_state,
      accel_detail: accel.initial_canonical_state,
    };
  }

  const ta: StepEvidence[] = auth.transcript ?? [];
  const tb: StepEvidence[] = accel.transcript ?? [];
  const minLen = Math.min(ta.length, tb.length);

  for (let i = 0; i < minLen; i++) {
    const sa = ta[i];
    const sb = tb[i];
    if (sa.step !== sb.step || sa.actor !== sb.actor) {
      return {
        category: "actor_mismatch",
        step: sa.step,
        message: `Active seat diverged at step ${sa.step}: auth=${String(sa.actor)} vs accel=${String(sb.actor)}.`,
        auth_detail: sa.actor,
        accel_detail: sb.actor,
      };
    }
    if (sa.canonical_state !== sb.canonical_state) {
      return {
        category: "step_state_mismatch",
        step: sa.step,
        message: `canonicalState diverged at step ${sa.step}.`,
        auth_detail: sa.canonical_state,
        accel_detail: sb.canonical_state,
      };
    }
    if (!arraysEqualStr(sa.sorted_legal_keys, sb.sorted_legal_keys)) {
      return {
        category: "legal_set_mismatch",
        step: sa.step,
        message: `Sorted legal action key set diverged at step ${sa.step}.`,
        auth_detail: sa.sorted_legal_keys,
        accel_detail: sb.sorted_legal_keys,
      };
    }
    if (sa.chosen_key !== sb.chosen_key) {
      return {
        category: "chosen_key_mismatch",
        step: sa.step,
        message: `Chosen semantic key diverged at step ${sa.step}: auth="${String(
          sa.chosen_key
        )}" vs accel="${String(sb.chosen_key)}".`,
        auth_detail: sa.chosen_key,
        accel_detail: sb.chosen_key,
      };
    }
  }

  if (
    accel.status === "incomplete" &&
    accel.failure &&
    (accel.failure.signature === "exact_key_illegal|step" ||
      accel.failure.signature === "exact_actor_mismatch|step")
  ) {
    return {
      category: "decision_rejected",
      step: accel.failure.step,
      message: `Accelerator rejected authoritative decision at step ${accel.failure.step}: ${accel.failure.message}`,
      auth_detail: auth.decisions?.[accel.failure.step] ?? null,
      accel_detail: accel.failure.message,
    };
  }

  if (ta.length !== tb.length) {
    return {
      category: "transcript_length_mismatch",
      step: minLen,
      message: `Transcript length diverged: auth=${ta.length} frames vs accel=${tb.length} frames.`,
      auth_detail: ta.length,
      accel_detail: tb.length,
    };
  }

  if (auth.status !== accel.status || auth.steps !== accel.steps) {
    return {
      category: "status_mismatch",
      step: Math.min(auth.steps, accel.steps),
      message: `Episode status/steps diverged: auth=${auth.status}@${auth.steps} vs accel=${accel.status}@${accel.steps}.`,
      auth_detail: { status: auth.status, steps: auth.steps },
      accel_detail: { status: accel.status, steps: accel.steps },
    };
  }

  if (auth.status === "failure" && accel.status === "failure") {
    if (
      auth.failure?.kind !== accel.failure?.kind ||
      auth.failure?.signature !== accel.failure?.signature
    ) {
      return {
        category: "failure_mismatch",
        step: Math.min(auth.failure?.step ?? 0, accel.failure?.step ?? 0),
        message: `Failure identity diverged: auth=${auth.failure?.kind} vs accel=${accel.failure?.kind}.`,
        auth_detail: auth.failure,
        accel_detail: accel.failure,
      };
    }
  }

  if (auth.final_canonical_state !== accel.final_canonical_state) {
    return {
      category: "step_state_mismatch",
      step: auth.steps,
      message: `Final canonicalState diverged at step ${auth.steps}.`,
      auth_detail: auth.final_canonical_state,
      accel_detail: accel.final_canonical_state,
    };
  }

  // Compare DERIVED winners (never equate omitted winners with explicit winners: [])
  if (!arraysEqualNum(auth.winners, accel.winners)) {
    return {
      category: "outcome_mismatch",
      step: auth.steps,
      message: `Derived winners diverged at step ${auth.steps}: auth=${JSON.stringify(
        auth.winners
      )} vs accel=${JSON.stringify(accel.winners)}.`,
      auth_detail: { outcome: auth.outcome, winners: auth.winners },
      accel_detail: { outcome: accel.outcome, winners: accel.winners },
    };
  }

  const sa = auth.outcome?.scores ?? null;
  const sb = accel.outcome?.scores ?? null;
  if ((sa === null) !== (sb === null) || (sa && sb && !arraysEqualNum(sa, sb))) {
    return {
      category: "outcome_mismatch",
      step: auth.steps,
      message: `Terminal scores diverged at step ${auth.steps}.`,
      auth_detail: auth.outcome,
      accel_detail: accel.outcome,
    };
  }

  return null;
}

/** P0-2 fix: drain full single-request iterator! */
async function runOne(
  executor: EpisodeExecutor,
  seed: number,
  decisions: readonly ExactDecision[],
  maxSteps: number,
  tag: string
): Promise<EpisodeExecutionResult> {
  const results: EpisodeExecutionResult[] = [];
  for await (const res of executor.execute([
    {
      request_id: tag,
      seed,
      max_steps: maxSteps,
      policy_mode: "exact_decisions",
      evidence_level: "canonical_debug",
      decisions: [...decisions],
    },
  ])) {
    results.push(res);
  }
  if (results.length !== 1) {
    throw new ProtocolError(`Parity executor expected 1 result for ${tag}, got ${results.length}.`);
  }
  return results[0];
}

async function shrinkParityDivergence(
  auth: EpisodeExecutor,
  accel: EpisodeExecutor,
  seed: number,
  decisions: readonly ExactDecision[],
  targetCategory: ParityDivergenceCategory,
  maxSteps: number
): Promise<ExactDecision[]> {
  if (decisions.length <= 1) return [...decisions];
  let lo = 0;
  let hi = decisions.length;
  let best = [...decisions];

  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    const prefix = decisions.slice(0, mid);
    const rAuth = await runOne(auth, seed, prefix, maxSteps, `pshrink-a-${seed}-${mid}`);
    const rAccel = await runOne(accel, seed, prefix, maxSteps, `pshrink-b-${seed}-${mid}`);
    const cmp = compareCanonicalEpisodes(rAuth, rAccel);
    if (cmp && cmp.category === targetCategory) {
      best = prefix;
      hi = mid;
    } else {
      lo = mid + 1;
    }
  }
  return best;
}

/**
 * Differential parity verifier between an authoritative game engine and an accelerator.
 * Fails closed unless BOTH subjects declare `actionKey`, `canonicalState`, and a
 * supported randomness mode (`deterministic` | `seeded`; `tape_driven` fails closed
 * until chance-tape protocol is implemented).
 */
export async function runParity(
  authoritative: EpisodeExecutor | PortableAdapter,
  accelerator: EpisodeExecutor | PortableAdapter,
  options: ParityOptions = {}
): Promise<ParityReport> {
  const maxGames = options.maxGames ?? 50;
  const maxSteps = options.maxSteps ?? 200;
  const seedStart = options.seedStart ?? 1;
  const batchSize = Math.max(1, Math.min(32, options.batchSize ?? 16));
  const maxDivergences = options.maxDivergences ?? 5;

  // P0-4 fix: validate budgets strictly
  if (!Number.isInteger(maxGames) || maxGames < 1) {
    throw new Error(`Parity maxGames must be an integer >= 1, got ${maxGames}.`);
  }
  if (!Number.isInteger(maxDivergences) || maxDivergences < 1) {
    throw new Error(`Parity maxDivergences must be an integer >= 1, got ${maxDivergences}.`);
  }
  if (!Number.isInteger(maxSteps) || maxSteps < 1) {
    throw new Error(`Parity maxSteps must be an integer >= 1, got ${maxSteps}.`);
  }

  const { executor: authExec, owned: ownAuth } = asExecutor(authoritative);
  const { executor: accelExec, owned: ownAccel } = asExecutor(accelerator);

  try {
    const authCaps = authExec.capabilities();
    const accelCaps = accelExec.capabilities();

    if (!authCaps.has_action_key || !authCaps.has_canonical_state) {
      throw new Error(
        `Authoritative subject "${authCaps.name}" must implement PortableAdapter (actionKey + canonicalState) for metabreak parity.`
      );
    }
    if (!accelCaps.has_action_key || !accelCaps.has_canonical_state) {
      throw new Error(
        `Accelerator subject "${accelCaps.name}" must implement PortableAdapter (actionKey + canonicalState) for metabreak parity.`
      );
    }
    if (authCaps.players !== accelCaps.players) {
      throw new Error(
        `Player count mismatch: authoritative=${authCaps.players} vs accelerator=${accelCaps.players}.`
      );
    }

    // P1-3 fix: enforce exact enum & fail closed on unimplemented tape_driven!
    if (authCaps.randomness === "tape_driven" || accelCaps.randomness === "tape_driven") {
      throw new Error(
        `Randomness mode "tape_driven" is not yet supported in parity (chance-tape exchange protocol is unimplemented).`
      );
    }
    if (
      !authCaps.randomness ||
      !accelCaps.randomness ||
      !SUPPORTED_PARITY_RANDOMNESS.has(authCaps.randomness) ||
      !SUPPORTED_PARITY_RANDOMNESS.has(accelCaps.randomness)
    ) {
      throw new Error(
        `Parity requires both subjects to declare a supported randomness mode ("deterministic" | "seeded"). Got auth=${String(
          authCaps.randomness
        )}, accel=${String(accelCaps.randomness)}.`
      );
    }
    if (authCaps.randomness !== accelCaps.randomness) {
      throw new Error(
        `Incompatible randomness modes for parity: auth="${authCaps.randomness}" vs accel="${accelCaps.randomness}".`
      );
    }

    const t0 = performance.now();
    let gamesChecked = 0;
    let totalStepsChecked = 0;
    const divergences: ParityDivergence[] = [];

    let cursor = 0;
    while (cursor < maxGames && divergences.length < maxDivergences) {
      const curBatch = Math.min(batchSize, maxGames - cursor);
      const authReqs = [];
      for (let j = 0; j < curBatch; j++) {
        const seed = seedStart + cursor + j;
        authReqs.push({
          request_id: `par-a-${seed}`,
          seed,
          max_steps: maxSteps,
          policy_mode: "random" as const,
          evidence_level: "canonical_debug" as const,
          rng_seed: mixSeed(seed, 0x9e3779b9),
        });
      }

      const authResults: EpisodeExecutionResult[] = [];
      for await (const r of authExec.execute(authReqs)) {
        authResults.push(r);
      }
      if (authResults.length !== authReqs.length) {
        throw new ProtocolError(
          `Authoritative executor returned ${authResults.length}/${authReqs.length} results.`
        );
      }
      authResults.sort((a, b) => a.seed - b.seed);

      const accelReqs = authResults.map((ar) => ({
        request_id: `par-b-${ar.seed}`,
        seed: ar.seed,
        max_steps: maxSteps,
        policy_mode: "exact_decisions" as const,
        evidence_level: "canonical_debug" as const,
        decisions: ar.decisions ?? [],
      }));

      const accelResults: EpisodeExecutionResult[] = [];
      for await (const r of accelExec.execute(accelReqs)) {
        accelResults.push(r);
      }
      if (accelResults.length !== accelReqs.length) {
        throw new ProtocolError(
          `Accelerator executor returned ${accelResults.length}/${accelReqs.length} results.`
        );
      }
      accelResults.sort((a, b) => a.seed - b.seed);

      for (let i = 0; i < authResults.length; i++) {
        const a = authResults[i];
        const b = accelResults[i];
        gamesChecked++;
        totalStepsChecked += a.steps;

        const cmp = compareCanonicalEpisodes(a, b);
        if (cmp && divergences.length < maxDivergences) {
          const origDecisions = (a.decisions ?? []).slice(0, cmp.step + 1);
          const shrunk = await shrinkParityDivergence(
            authExec,
            accelExec,
            a.seed,
            origDecisions,
            cmp.category,
            maxSteps
          );
          divergences.push({
            seed: a.seed,
            category: cmp.category,
            divergence_step: cmp.step,
            message: cmp.message,
            original_steps: origDecisions.length,
            shrunk_steps: shrunk.length,
            decisions: shrunk,
            auth_detail: cmp.auth_detail,
            accel_detail: cmp.accel_detail,
          });
        }
      }

      cursor += curBatch;
    }

    return {
      schema_version: "parity-report.v1",
      generated_at: realNowIso(),
      authoritative_game: authCaps.name,
      accelerator_game: accelCaps.name,
      players: authCaps.players,
      randomness_auth: authCaps.randomness,
      randomness_accel: accelCaps.randomness,
      games_checked: gamesChecked,
      total_steps_checked: totalStepsChecked,
      elapsed_ms: round2(Math.max(0.1, performance.now() - t0)),
      // P0-4 fix: forbid passed=true when gamesChecked === 0!
      passed: gamesChecked > 0 && divergences.length === 0,
      divergences,
    };
  } finally {
    if (ownAuth) await authExec.close();
    if (ownAccel) await accelExec.close();
  }
}
