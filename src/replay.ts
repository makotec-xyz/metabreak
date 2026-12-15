import {
  type MetabreakAdapter,
  type Outcome,
  type TraceArtifact,
  applyStep,
  formatActionLabel,
} from "./adapter.js";
import { deriveWinners, validateOutcome } from "./check.js";

export interface ReplayStepLog {
  step: number;
  actor: number;
  actionIndex: number;
  actionLabel: string;
  fingerprint: string;
}

export interface ReplayResult {
  reproduced: boolean;
  reason: string;
  stepsExecuted: number;
  initialFingerprint: string;
  finalFingerprint: string;
  outcome: Outcome | null;
  logs: ReplayStepLog[];
}

export function replayTrace<S, A>(
  adapter: MetabreakAdapter<S, A>,
  trace: TraceArtifact,
  maxSteps = 500
): ReplayResult {
  const logs: ReplayStepLog[] = [];
  const seenFingerprints = new Map<string, number>();

  let state: S;
  let initialFingerprint = "";
  let finalFingerprint = "";

  try {
    state = adapter.reset(trace.seed);
    initialFingerprint = String(adapter.fingerprint(state));
    finalFingerprint = initialFingerprint;
    seenFingerprints.set(initialFingerprint, 0);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      reproduced: trace.kind === "exception",
      reason: `reset(${trace.seed}) threw: ${msg}`,
      stepsExecuted: 0,
      initialFingerprint,
      finalFingerprint,
      outcome: null,
      logs,
    };
  }

  for (let i = 0; i < trace.actions.length && i < maxSteps; i++) {
    let active: number | null;
    try {
      active = adapter.actor(state);
    } catch (err) {
      return {
        reproduced: trace.kind === "exception",
        reason: `actor() threw at step ${i}: ${err instanceof Error ? err.message : String(err)}`,
        stepsExecuted: i,
        initialFingerprint,
        finalFingerprint,
        outcome: null,
        logs,
      };
    }

    if (active === null) {
      break;
    }

    if (typeof active !== "number" || !Number.isInteger(active) || active < 0 || active >= adapter.players) {
      return {
        reproduced: trace.kind === "invalid_actor",
        reason: `invalid actor=${String(active)} at step ${i}`,
        stepsExecuted: i,
        initialFingerprint,
        finalFingerprint,
        outcome: null,
        logs,
      };
    }

    let legalActions: readonly A[];
    try {
      legalActions = adapter.legal(state);
    } catch (err) {
      return {
        reproduced: trace.kind === "exception",
        reason: `legal() threw at step ${i}: ${err instanceof Error ? err.message : String(err)}`,
        stepsExecuted: i,
        initialFingerprint,
        finalFingerprint,
        outcome: null,
        logs,
      };
    }

    if (!Array.isArray(legalActions) || legalActions.length === 0) {
      return {
        reproduced: trace.kind === "empty_legal_non_terminal",
        reason: `empty legal() at step ${i} while actor=${active}`,
        stepsExecuted: i,
        initialFingerprint,
        finalFingerprint,
        outcome: null,
        logs,
      };
    }

    const idx = trace.actions[i];
    if (idx < 0 || idx >= legalActions.length) {
      return {
        reproduced: false,
        reason: `action index ${idx} out of bounds [0..${legalActions.length - 1}] at step ${i}`,
        stepsExecuted: i,
        initialFingerprint,
        finalFingerprint,
        outcome: null,
        logs,
      };
    }

    const action = legalActions[idx];
    const label = formatActionLabel(action);

    try {
      state = applyStep(adapter, state, action);
      finalFingerprint = String(adapter.fingerprint(state));
    } catch (err) {
      logs.push({
        step: i,
        actor: active,
        actionIndex: idx,
        actionLabel: label,
        fingerprint: "<threw>",
      });
      return {
        reproduced: trace.kind === "exception",
        reason: `step() threw at step ${i} (${label}): ${err instanceof Error ? err.message : String(err)}`,
        stepsExecuted: i + 1,
        initialFingerprint,
        finalFingerprint,
        outcome: null,
        logs,
      };
    }

    logs.push({
      step: i,
      actor: active,
      actionIndex: idx,
      actionLabel: label,
      fingerprint: finalFingerprint,
    });

    const prev = seenFingerprints.get(finalFingerprint);
    if (trace.kind === "cycle" && prev !== undefined) {
      return {
        reproduced: true,
        reason: `Cycle reproduced: fingerprint ${finalFingerprint} repeated at step ${prev} -> ${i + 1}.`,
        stepsExecuted: i + 1,
        initialFingerprint,
        finalFingerprint,
        outcome: null,
        logs,
      };
    }
    if (prev === undefined) {
      seenFingerprints.set(finalFingerprint, i + 1);
    }
  }

  // Post-loop terminal check
  const active = adapter.actor(state);
  if (active === null) {
    const out = adapter.outcome(state);
    const errMsg = validateOutcome(out, adapter.players);
    if (errMsg) {
      return {
        reproduced: trace.kind === "invalid_outcome",
        reason: errMsg,
        stepsExecuted: logs.length,
        initialFingerprint,
        finalFingerprint,
        outcome: null,
        logs,
      };
    }
    if (out) {
      const winners = deriveWinners(out, adapter.players);
      if (trace.kind === "fastest_win") {
        const won = winners.includes(0) && logs.length === trace.steps;
        return {
          reproduced: won,
          reason: won
            ? `Fastest win reproduced in ${logs.length} steps (score=${out.scores[0]}).`
            : `Did not match fastest_win (winners=${JSON.stringify(winners)}, steps=${logs.length}).`,
          stepsExecuted: logs.length,
          initialFingerprint,
          finalFingerprint,
          outcome: out,
          logs,
        };
      }
      if (trace.kind === "max_score") {
        const matched = trace.score === undefined || out.scores[0] >= trace.score;
        return {
          reproduced: matched,
          reason: matched
            ? `Max score reproduced: ${out.scores[0]} in ${logs.length} steps.`
            : `Score ${out.scores[0]} < expected ${trace.score}.`,
          stepsExecuted: logs.length,
          initialFingerprint,
          finalFingerprint,
          outcome: out,
          logs,
        };
      }
      return {
        reproduced: false,
        reason: `Reached terminal state normally (scores=${JSON.stringify(out.scores)}), expected ${trace.kind}.`,
        stepsExecuted: logs.length,
        initialFingerprint,
        finalFingerprint,
        outcome: out,
        logs,
      };
    }
  }

  if (trace.kind === "stall_limit") {
    return {
      reproduced: true,
      reason: `Stall reproduced: non-terminal after ${logs.length} steps.`,
      stepsExecuted: logs.length,
      initialFingerprint,
      finalFingerprint,
      outcome: null,
      logs,
    };
  }

  return {
    reproduced: false,
    reason: `Trace ended after ${logs.length} steps without reproducing ${trace.kind}.`,
    stepsExecuted: logs.length,
    initialFingerprint,
    finalFingerprint,
    outcome: null,
    logs,
  };
}
