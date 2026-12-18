import type { Outcome, PortableAdapter, TraceArtifact } from "./adapter.js";
import { type EpisodeExecutor, LocalEpisodeExecutor } from "./executor.js";
import { type EpisodeExecutionResult, ProtocolError, type StepEvidence } from "./protocol.js";

export type ReplayVerdict = "REPRODUCED" | "RESOLVED" | "INCONCLUSIVE";

export interface ReplayResult {
  verdict: ReplayVerdict;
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
 *
 * Returns a 3-state verdict so coding agents never confuse a broken adapter or
 * malformed trace with a verified fix:
 *   - REPRODUCED: exact break/exploit/failure reproduced.
 *   - RESOLVED: trace executed cleanly against current rules and the original break no longer occurs.
 *   - INCONCLUSIVE: invalid trace schema, unresolved action key/actor mismatch, or inconsistent trace metadata.
 */
export async function replayTrace(
  target: EpisodeExecutor | PortableAdapter,
  trace: TraceArtifact,
  maxStepsOverride?: number
): Promise<ReplayResult> {
  if (!trace || trace.schema_version !== "trace.v2" || !Array.isArray(trace.decisions)) {
    return {
      verdict: "INCONCLUSIVE",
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

    const makeResult = (verdict: ReplayVerdict, reason: string): ReplayResult => ({
      ...base,
      verdict,
      reproduced: verdict === "REPRODUCED",
      reason,
    });

    // non_deterministic requires running twice and proving divergence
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
      const trailingUnused = trace.decisions.length > Math.max(res.steps, res2.steps);
      if (exactKeyErr1 && exactKeyErr2) {
        return makeResult(
          "INCONCLUSIVE",
          `Trace decisions failed exact resolution on both runs: ${res.failure?.message ?? ""}`
        );
      }
      if (trailingUnused) {
        return makeResult(
          "INCONCLUSIVE",
          `Trace has trailing unconsumed decisions (${trace.decisions.length} > max executed steps ${Math.max(
            res.steps,
            res2.steps
          )}).`
        );
      }
      const diverged = runsDiffer(res, res2);
      return makeResult(
        diverged ? "REPRODUCED" : "RESOLVED",
        diverged
          ? "Non-determinism reproduced: two identical replays diverged."
          : "Two identical replays matched deterministically; non-determinism resolved."
      );
    }

    // Unresolved action key or actor mismatch is ALWAYS INCONCLUSIVE (never RESOLVED!)
    if (
      res.status === "incomplete" &&
      res.failure &&
      (res.failure.signature === "exact_key_illegal|step" ||
        res.failure.signature === "exact_actor_mismatch|step")
    ) {
      return makeResult("INCONCLUSIVE", res.failure.message);
    }

    if (trace.kind === "cycle") {
      if (res.steps !== trace.decisions.length || trace.steps !== trace.decisions.length) {
        return makeResult(
          "INCONCLUSIVE",
          `Cycle trace metadata mismatch (executed=${res.steps}, trace.steps=${trace.steps}, decisions=${trace.decisions.length}).`
        );
      }
      if (res.cycle) {
        const keyOk = !trace.cycle_key || res.cycle.cycle_key === trace.cycle_key;
        const startOk =
          trace.cycle_start_step === undefined ||
          res.cycle.start_step === trace.cycle_start_step;
        const endOk =
          trace.cycle_end_step === undefined || res.cycle.end_step === trace.cycle_end_step;
        if (keyOk && startOk && endOk) {
          return makeResult(
            "REPRODUCED",
            `Cycle reproduced: cycleKey ${res.cycle.cycle_key} repeated at step ${res.cycle.start_step} -> ${res.cycle.end_step}.`
          );
        }
        return makeResult(
          "INCONCLUSIVE",
          `Cycle differed (got key=${res.cycle.cycle_key} ${res.cycle.start_step}->${res.cycle.end_step}, expected ${trace.cycle_start_step}->${trace.cycle_end_step}).`
        );
      }
      return makeResult(
        "RESOLVED",
        `All ${res.steps} decisions executed cleanly with no cycle detected.`
      );
    }

    if (trace.kind === "fastest_win") {
      if (trace.decisions.length !== trace.steps || res.steps < trace.decisions.length) {
        return makeResult(
          "INCONCLUSIVE",
          `Fastest win trace had unconsumed decisions (executed=${res.steps}, trace.steps=${trace.steps}, decisions=${trace.decisions.length}).`
        );
      }
      if (res.status === "terminal" && res.outcome) {
        const won = res.winners.length === 1 && res.winners[0] === 0;
        const stepOk = res.steps === trace.steps;
        const scoreOk =
          trace.score === undefined ||
          trace.score === null ||
          res.outcome.scores[0] === trace.score;
        if (won && stepOk && scoreOk) {
          return makeResult(
            "REPRODUCED",
            `Fastest win reproduced in ${res.steps} steps (score=${res.outcome.scores[0]}).`
          );
        }
        if (won && stepOk && !scoreOk) {
          return makeResult(
            "INCONCLUSIVE",
            `Score drift detected: trace still wins in ${res.steps} steps, but score drifted from ${trace.score} to ${res.outcome.scores[0]}.`
          );
        }
        return makeResult(
          "RESOLVED",
          `Trace no longer achieves the recorded fastest win (won=${won}, steps=${res.steps}/${trace.steps}, score=${res.outcome.scores[0]}/${trace.score}).`
        );
      }
      if (res.status === "failure") {
        return makeResult(
          "INCONCLUSIVE",
          `Episode failed with ${res.failure?.kind ?? "error"} instead of completing cleanly.`
        );
      }
      return makeResult(
        "RESOLVED",
        `Trace did not reach terminal win after ${res.steps} steps (exploit resolved).`
      );
    }

    if (trace.kind === "max_score") {
      if (trace.decisions.length !== trace.steps || res.steps < trace.decisions.length) {
        return makeResult(
          "INCONCLUSIVE",
          `Max score trace had unconsumed decisions (executed=${res.steps}, trace.steps=${trace.steps}, decisions=${trace.decisions.length}).`
        );
      }
      if (res.status === "terminal" && res.outcome) {
        const scoreOk =
          trace.score === undefined ||
          trace.score === null ||
          res.outcome.scores[0] === trace.score;
        if (scoreOk) {
          return makeResult(
            "REPRODUCED",
            `Max score reproduced: ${res.outcome.scores[0]} in ${res.steps} steps.`
          );
        }
        const sameOutcomeClass =
          trace.winners === undefined ||
          JSON.stringify([...res.winners].sort((a, b) => a - b)) ===
            JSON.stringify([...trace.winners].sort((a, b) => a - b));
        if (sameOutcomeClass) {
          return makeResult(
            "INCONCLUSIVE",
            `Score drift detected: terminal outcome class matched (${JSON.stringify(
              res.winners
            )}), but score drifted from ${trace.score} to ${res.outcome.scores[0]} in ${res.steps} steps.`
          );
        }
        return makeResult(
          "RESOLVED",
          `Outcome class and score changed (${trace.score} → ${res.outcome.scores[0]}) in ${res.steps} steps.`
        );
      }
      if (res.status === "failure") {
        return makeResult("INCONCLUSIVE", `Episode failed with ${res.failure?.kind ?? "error"}.`);
      }
      return makeResult("RESOLVED", `Trace did not reach terminal max_score after ${res.steps} steps.`);
    }

    if (trace.kind === "stall_limit") {
      if (trace.steps <= 0 || trace.decisions.length !== trace.steps) {
        return makeResult(
          "INCONCLUSIVE",
          `Stall trace metadata invalid (steps=${trace.steps}, decisions=${trace.decisions.length}).`
        );
      }
      if (
        res.status === "failure" &&
        res.failure?.kind === "stall_limit" &&
        res.steps === trace.steps
      ) {
        return makeResult("REPRODUCED", `Stall reproduced: non-terminal after ${res.steps} steps.`);
      }
      if (res.status === "terminal") {
        return makeResult(
          "RESOLVED",
          `Game now terminates cleanly in ${res.steps} steps (stall resolved).`
        );
      }
      return makeResult(
        "INCONCLUSIVE",
        `Stall did not reproduce cleanly (status=${res.status}, steps=${res.steps}/${trace.steps}).`
      );
    }

    // Invariant / exception failure kinds
    if (res.status === "failure" && res.failure) {
      const kindOk = res.failure.kind === trace.kind;
      const sigOk =
        !trace.failure_signature || res.failure.signature === trace.failure_signature;
      const stepOk = res.steps === trace.steps && trace.decisions.length <= res.steps;
      if (kindOk && sigOk && stepOk) {
        return makeResult(
          "REPRODUCED",
          `Failure [${res.failure.kind}] reproduced: ${res.failure.message}`
        );
      }
      return makeResult(
        "INCONCLUSIVE",
        `Different failure or step count: got ${res.failure.kind}@${res.steps} (${res.failure.signature}), expected ${trace.kind}@${trace.steps}.`
      );
    }

    // All decisions executed cleanly with zero failure -> original crash/invariant failure is RESOLVED!
    if (res.steps === trace.decisions.length) {
      return makeResult(
        "RESOLVED",
        `Original ${trace.kind} did not occur; all ${res.steps} decisions executed cleanly (status=${res.status}).`
      );
    }

    return makeResult(
      "INCONCLUSIVE",
      `Trace ended early at step ${res.steps}/${trace.decisions.length} (status=${res.status}).`
    );
  } finally {
    if (owned) await executor.close();
  }
}
