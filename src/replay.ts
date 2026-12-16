import type { Outcome, PortableAdapter, TraceArtifact } from "./adapter.js";
import { type EpisodeExecutor, LocalEpisodeExecutor } from "./executor.js";
import { type EpisodeExecutionResult, ProtocolError, type StepEvidence } from "./protocol.js";

export interface ReplayResult {
  reproduced: boolean;
  reason: string;
  stepsExecuted: number;
  initialCanonicalState: string;
  finalCanonicalState: string;
  outcome: Outcome | null;
  transcript: StepEvidence[];
}

async function runSingleReplay(
  executor: EpisodeExecutor,
  trace: TraceArtifact,
  maxSteps: number,
  tag: string
): Promise<EpisodeExecutionResult> {
  const results: EpisodeExecutionResult[] = [];
  for await (const r of executor.execute([
    {
      request_id: tag,
      seed: trace.seed,
      max_steps: maxSteps,
      policy_mode: "exact_decisions",
      evidence_level: "transcript",
      decisions: trace.decisions,
      detect_cycles: trace.kind === "cycle",
    },
  ])) {
    results.push(r);
  }
  if (results.length !== 1) {
    throw new ProtocolError(`Replay expected 1 result, got ${results.length}.`);
  }
  return results[0];
}

function runsDiffer(a: EpisodeExecutionResult, b: EpisodeExecutionResult): boolean {
  if (a.status !== b.status || a.steps !== b.steps) return true;
  if (a.initial_canonical_state !== b.initial_canonical_state) return true;
  if (a.final_canonical_state !== b.final_canonical_state) return true;
  if (JSON.stringify(a.winners) !== JSON.stringify(b.winners)) return true;
  if (JSON.stringify(a.outcome?.scores ?? null) !== JSON.stringify(b.outcome?.scores ?? null)) return true;
  if (JSON.stringify(a.failure ?? null) !== JSON.stringify(b.failure ?? null)) return true;
  const ta = a.transcript ?? [];
  const tb = b.transcript ?? [];
  if (ta.length !== tb.length) return true;
  for (let i = 0; i < ta.length; i++) {
    if (ta[i].canonical_state !== tb[i].canonical_state || ta[i].actor !== tb[i].actor) {
      return true;
    }
  }
  return false;
}

/**
 * Strictly replays an ExactTrace v2 (`schema_version === "trace.v2"`,
 * `decisions: { actor, key }[]`) through the canonical episode state machine.
 * Fails closed on stale schema, trailing unconsumed decisions, illegal/ambiguous keys,
 * and supports repeated-run verification for `non_deterministic` traces.
 */
export async function replayTrace(
  target: EpisodeExecutor | PortableAdapter,
  trace: TraceArtifact,
  maxStepsOverride?: number
): Promise<ReplayResult> {
  if (!trace || trace.schema_version !== "trace.v2" || !Array.isArray(trace.decisions)) {
    return {
      reproduced: false,
      reason: `Invalid or unsupported trace schema_version="${String(
        (trace as { schema_version?: unknown })?.schema_version
      )}" (expected "trace.v2" with decisions[]).`,
      stepsExecuted: 0,
      initialCanonicalState: "",
      finalCanonicalState: "",
      outcome: null,
      transcript: [],
    };
  }

  const owned = !("execute" in target && typeof target.execute === "function");
  const executor: EpisodeExecutor = owned
    ? new LocalEpisodeExecutor(target as PortableAdapter)
    : (target as EpisodeExecutor);

  const maxSteps =
    maxStepsOverride ??
    trace.max_steps ??
    (trace.kind === "stall_limit"
      ? Math.max(1, trace.steps)
      : Math.max(500, trace.decisions.length + 1));

  try {
    const res = await runSingleReplay(executor, trace, maxSteps, `replay-${trace.kind}-s${trace.seed}`);

    const base = {
      stepsExecuted: res.steps,
      initialCanonicalState: res.initial_canonical_state ?? "",
      finalCanonicalState: res.final_canonical_state ?? "",
      outcome: res.outcome,
      transcript: res.transcript ?? [],
    };

    // P1-11: non_deterministic requires running twice, proving divergence, and no stale trailing illegal keys!
    if (trace.kind === "non_deterministic") {
      const res2 = await runSingleReplay(
        executor,
        trace,
        maxSteps,
        `replay-nondet2-s${trace.seed}`
      );
      const exactKeyErr1 =
        res.status === "incomplete" &&
        (res.failure?.signature === "exact_key_illegal|step" ||
          res.failure?.signature === "exact_actor_mismatch|step");
      const exactKeyErr2 =
        res2.status === "incomplete" &&
        (res2.failure?.signature === "exact_key_illegal|step" ||
          res2.failure?.signature === "exact_actor_mismatch|step");
      const trailingUnused =
        trace.decisions.length > Math.max(res.steps, res2.steps);
      if (exactKeyErr1 && exactKeyErr2) {
        return {
          ...base,
          reproduced: false,
          reason: `Trace decisions failed exact resolution on both runs: ${res.failure?.message ?? ""}`,
        };
      }
      if (trailingUnused) {
        return {
          ...base,
          reproduced: false,
          reason: `Trace has trailing unconsumed decisions (${trace.decisions.length} > max executed steps ${Math.max(
            res.steps,
            res2.steps
          )}).`,
        };
      }
      const diverged = runsDiffer(res, res2);
      return {
        ...base,
        reproduced: diverged,
        reason: diverged
          ? "Non-determinism reproduced: two identical replays diverged."
          : "Two identical replays matched; non-determinism did not reproduce.",
      };
    }

    if (
      res.status === "incomplete" &&
      res.failure &&
      (res.failure.signature === "exact_key_illegal|step" ||
        res.failure.signature === "exact_actor_mismatch|step")
    ) {
      return {
        ...base,
        reproduced: false,
        reason: res.failure.message,
      };
    }

    if (trace.kind === "cycle") {
      if (res.cycle) {
        const keyOk = !trace.cycle_key || res.cycle.cycle_key === trace.cycle_key;
        const startOk =
          trace.cycle_start_step === undefined ||
          res.cycle.start_step === trace.cycle_start_step;
        const endOk =
          trace.cycle_end_step === undefined || res.cycle.end_step === trace.cycle_end_step;
        const consumedOk =
          res.steps === trace.steps && res.steps === trace.decisions.length;
        const ok = keyOk && startOk && endOk && consumedOk;
        return {
          ...base,
          reproduced: ok,
          reason: ok
            ? `Cycle reproduced: cycleKey ${res.cycle.cycle_key} repeated at step ${res.cycle.start_step} -> ${res.cycle.end_step}.`
            : `Cycle mismatch (got key=${res.cycle.cycle_key} ${res.cycle.start_step}->${res.cycle.end_step}, steps=${res.steps}/${trace.steps}, decisions=${trace.decisions.length}).`,
        };
      }
      return {
        ...base,
        reproduced: false,
        reason: `No cycle reproduced after ${res.steps} steps.`,
      };
    }

    if (trace.kind === "fastest_win") {
      if (res.status === "terminal" && res.outcome) {
        const won = res.winners.length === 1 && res.winners[0] === 0;
        const stepOk = res.steps === trace.steps && res.steps === trace.decisions.length;
        const scoreOk =
          trace.score === undefined ||
          trace.score === null ||
          res.outcome.scores[0] === trace.score;
        const ok = won && stepOk && scoreOk;
        return {
          ...base,
          reproduced: ok,
          reason: ok
            ? `Fastest win reproduced in ${res.steps} steps (score=${res.outcome.scores[0]}).`
            : `Fastest win mismatch (won=${won}, steps=${res.steps}/${trace.steps}, decisions=${trace.decisions.length}, score=${res.outcome.scores[0]}/${trace.score}).`,
        };
      }
      return {
        ...base,
        reproduced: false,
        reason: `Did not reach terminal win (status=${res.status}, steps=${res.steps}).`,
      };
    }

    if (trace.kind === "max_score") {
      if (res.status === "terminal" && res.outcome) {
        const stepOk = res.steps === trace.steps && res.steps === trace.decisions.length;
        const scoreOk =
          trace.score === undefined ||
          trace.score === null ||
          res.outcome.scores[0] === trace.score;
        const ok = stepOk && scoreOk;
        return {
          ...base,
          reproduced: ok,
          reason: ok
            ? `Max score reproduced: ${res.outcome.scores[0]} in ${res.steps} steps.`
            : `Max score mismatch (score=${res.outcome.scores[0]}/${trace.score}, steps=${res.steps}/${trace.steps}, decisions=${trace.decisions.length}).`,
        };
      }
      return {
        ...base,
        reproduced: false,
        reason: `Did not reach terminal state (status=${res.status}).`,
      };
    }

    if (trace.kind === "stall_limit") {
      const ok =
        trace.steps > 0 &&
        res.status === "failure" &&
        res.failure?.kind === "stall_limit" &&
        res.steps === trace.steps &&
        res.steps === trace.decisions.length;
      return {
        ...base,
        reproduced: ok,
        reason: ok
          ? `Stall reproduced: non-terminal after ${res.steps} steps.`
          : `Stall NOT reproduced (status=${res.status}, steps=${res.steps}/${trace.steps}, decisions=${trace.decisions.length}).`,
      };
    }

    if (res.status === "failure" && res.failure) {
      const kindOk = res.failure.kind === trace.kind;
      const sigOk =
        !trace.failure_signature || res.failure.signature === trace.failure_signature;
      const stepOk =
        res.steps === trace.steps && trace.decisions.length <= res.steps;
      const ok = kindOk && sigOk && stepOk;
      return {
        ...base,
        reproduced: ok,
        reason: ok
          ? `Failure [${res.failure.kind}] reproduced: ${res.failure.message}`
          : `Failure mismatch: got ${res.failure.kind}@${res.steps} (${res.failure.signature}), expected ${trace.kind}@${trace.steps} (decisions=${trace.decisions.length}).`,
      };
    }

    return {
      ...base,
      reproduced: false,
      reason: `Expected ${trace.kind}, but episode ended with status=${res.status} after ${res.steps} steps.`,
    };
  } finally {
    if (owned) await executor.close();
  }
}
