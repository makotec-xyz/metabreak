import type { ExactDecision, Outcome, PortableAdapter } from "./adapter.js";
import { type EpisodeExecutor, LocalEpisodeExecutor } from "./executor.js";
import type { EpisodeExecutionResult, StepEvidence } from "./protocol.js";
import { mixSeed } from "./rng.js";
import { round2 } from "./stats.js";

export type ParityDivergenceCategory =
  | "initial_state_mismatch"
  | "actor_mismatch"
  | "legal_set_mismatch"
  | "step_state_mismatch"
  | "decision_rejected"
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

function arraysEqual(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function outcomesEqual(a: Outcome | null, b: Outcome | null): boolean {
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

interface RawComparison {
  category: ParityDivergenceCategory;
  step: number;
  message: string;
  auth_detail: unknown;
  accel_detail: unknown;
}

function compareCanonicalEpisodes(
  auth: EpisodeExecutionResult,
  accel: EpisodeExecutionResult
): RawComparison | null {
  if (auth.initial_canonical_state !== accel.initial_canonical_state) {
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
    if (sa.actor !== sb.actor) {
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
    if (!arraysEqual(sa.sorted_legal_keys, sb.sorted_legal_keys)) {
      return {
        category: "legal_set_mismatch",
        step: sa.step,
        message: `Sorted legal action key set diverged at step ${sa.step}.`,
        auth_detail: sa.sorted_legal_keys,
        accel_detail: sb.sorted_legal_keys,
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

  if (auth.status !== accel.status) {
    return {
      category: "status_mismatch",
      step: Math.min(auth.steps, accel.steps),
      message: `Episode status diverged: auth=${auth.status} vs accel=${accel.status}.`,
      auth_detail: auth.status,
      accel_detail: accel.status,
    };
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

  if (!outcomesEqual(auth.outcome, accel.outcome)) {
    return {
      category: "outcome_mismatch",
      step: auth.steps,
      message: `Terminal outcome diverged at step ${auth.steps}.`,
      auth_detail: auth.outcome,
      accel_detail: accel.outcome,
    };
  }

  return null;
}

async function runOne(
  executor: EpisodeExecutor,
  seed: number,
  decisions: readonly ExactDecision[],
  maxSteps: number,
  tag: string
): Promise<EpisodeExecutionResult> {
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
    return res;
  }
  throw new Error(`Parity executor returned no result for ${tag}.`);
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
  // Binary search shortest prefix that still triggers the exact same divergence category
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
 * Fails closed unless BOTH subjects declare `actionKey`, `canonicalState`, and a valid
 * randomness mode (`deterministic` | `seeded` | `tape_driven`).
 */
export async function runParity(
  authoritative: EpisodeExecutor | PortableAdapter,
  accelerator: EpisodeExecutor | PortableAdapter,
  options: ParityOptions = {}
): Promise<ParityReport> {
  const { executor: authExec, owned: ownAuth } = asExecutor(authoritative);
  const { executor: accelExec, owned: ownAccel } = asExecutor(accelerator);

  try {
    const authCaps = authExec.capabilities();
    const accelCaps = accelExec.capabilities();

    // P0 fail-closed capability gates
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
    if (!authCaps.randomness || !accelCaps.randomness) {
      throw new Error(
        `Parity requires both subjects to declare randomness mode ("deterministic" | "seeded" | "tape_driven"). Got auth=${String(
          authCaps.randomness
        )}, accel=${String(accelCaps.randomness)}.`
      );
    }
    if (authCaps.randomness !== accelCaps.randomness) {
      throw new Error(
        `Incompatible randomness modes for parity: auth="${authCaps.randomness}" vs accel="${accelCaps.randomness}".`
      );
    }

    const maxGames = options.maxGames ?? 50;
    const maxSteps = options.maxSteps ?? 200;
    const seedStart = options.seedStart ?? 1;
    const batchSize = Math.max(1, Math.min(32, options.batchSize ?? 16));
    const maxDivergences = options.maxDivergences ?? 5;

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
      generated_at: new Date().toISOString(),
      authoritative_game: authCaps.name,
      accelerator_game: accelCaps.name,
      players: authCaps.players,
      randomness_auth: authCaps.randomness,
      randomness_accel: accelCaps.randomness,
      games_checked: gamesChecked,
      total_steps_checked: totalStepsChecked,
      elapsed_ms: round2(Math.max(0.1, performance.now() - t0)),
      passed: divergences.length === 0,
      divergences,
    };
  } finally {
    if (ownAuth) await authExec.close();
    if (ownAccel) await accelExec.close();
  }
}
