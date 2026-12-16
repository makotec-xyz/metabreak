import {
  type ExactDecision,
  type FailureKind,
  type Outcome,
  type PortableAdapter,
  applyStep,
} from "./adapter.js";
import {
  DuplicateActionKeyError,
  canonicalJson,
  resolveActionKeys,
  resolveExactActionKey,
} from "./canonical.js";
import type {
  EpisodeCycle,
  EpisodeExecutionResult,
  EpisodeFailure,
  EpisodeRequest,
  StepEvidence,
} from "./protocol.js";
import { SeededRng, mixSeed } from "./rng.js";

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
    return [...outcome.winners];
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

export function buildFailureSignature(kind: FailureKind, phase: string, err: unknown): string {
  const raw = err instanceof Error ? `${err.name}:${err.message}` : String(err);
  // Strip volatile numbers (e.g. turn=4 -> turn=#) so shrinking preserves exact bug identity
  const normalized = raw.replace(/\d+/g, "#").slice(0, 120);
  return `${kind}|${phase}|${normalized}`;
}

function getCanonicalStateStr<S, A>(adapter: PortableAdapter<S, A>, state: S): string {
  if (adapter.canonicalState) {
    return canonicalJson(adapter.canonicalState(state));
  }
  return canonicalJson(String(adapter.fingerprint(state)));
}

function getCycleKeyStr<S, A>(adapter: PortableAdapter<S, A>, state: S): string {
  if (adapter.cycleKey) {
    return String(adapter.cycleKey(state));
  }
  return String(adapter.fingerprint(state));
}

/**
 * ONE canonical episode state machine shared by `check`, `hunt`, `replay`, and `parity`.
 * Guarantees identical terminal, empty-legal, stall, determinism, and action-key semantics.
 */
export function runCanonicalEpisode<S, A>(
  adapter: PortableAdapter<S, A>,
  req: EpisodeRequest
): EpisodeExecutionResult {
  const needDecisions = req.evidence_level !== "summary" || req.detect_cycles === true;
  const needTranscript =
    req.evidence_level === "transcript" || req.evidence_level === "canonical_debug";
  const needCanonical = req.evidence_level === "canonical_debug" || needTranscript;

  const decisions: ExactDecision[] = [];
  const controlledGenome: number[] = [];
  const transcript: StepEvidence[] = [];
  const offeredCounts: Record<string, number> | undefined = req.collect_action_counts
    ? {}
    : undefined;
  const selectedCounts: Record<string, number> | undefined = req.collect_action_counts
    ? {}
    : undefined;

  const rng = new SeededRng(req.rng_seed ?? mixSeed(req.seed, 0x9e3779b9));
  const oppRng = new SeededRng(req.opp_rng_seed ?? mixSeed(req.seed, 0x517cc1b7));
  const huntMode = req.hunt_mode ?? (adapter.players === 1 ? "solo" : "vs_random");

  const fail = (
    kind: FailureKind,
    phase: string,
    message: string,
    step: number,
    errForSig?: unknown,
    initCanon?: string,
    lastCanon?: string
  ): EpisodeExecutionResult => {
    const failure: EpisodeFailure = {
      kind,
      signature: buildFailureSignature(kind, phase, errForSig ?? message),
      message,
      step,
    };
    return {
      request_id: req.request_id,
      seed: req.seed,
      status: "failure",
      steps: step,
      outcome: null,
      winners: [],
      controlled_genome: req.policy_mode === "genome" ? controlledGenome : undefined,
      decisions: needDecisions ? decisions : undefined,
      failure,
      initial_canonical_state: initCanon,
      final_canonical_state: lastCanon,
      transcript: needTranscript ? transcript : undefined,
      offered_counts: offeredCounts,
      selected_counts: selectedCounts,
    };
  };

  let state: S;
  let initialCanon: string | undefined;
  let lastCanon: string | undefined;
  const seenCycleKeys = new Map<string, number>();
  let firstCycle: EpisodeCycle | undefined;

  try {
    state = adapter.reset(req.seed);
  } catch (err) {
    return fail(
      "exception",
      "reset",
      `reset(${req.seed}) threw: ${err instanceof Error ? err.message : String(err)}`,
      0,
      err
    );
  }

  try {
    if (needCanonical) {
      initialCanon = getCanonicalStateStr(adapter, state);
      lastCanon = initialCanon;
    }
    if (req.detect_cycles) {
      seenCycleKeys.set(getCycleKeyStr(adapter, state), 0);
    }
  } catch (err) {
    return fail(
      "exception",
      "initial_state",
      `Initial state serialization threw: ${err instanceof Error ? err.message : String(err)}`,
      0,
      err
    );
  }

  let stepsExecuted = 0;
  let controlledCursor = 0;

  for (let step = 0; step < req.max_steps; step++) {
    let active: number | null;
    try {
      active = adapter.actor(state);
    } catch (err) {
      return fail(
        "exception",
        "actor",
        `actor() threw at step ${step}: ${err instanceof Error ? err.message : String(err)}`,
        step,
        err,
        initialCanon,
        lastCanon
      );
    }

    if (active === null) {
      return finalizeTerminal(
        adapter,
        state,
        req,
        step,
        decisions,
        controlledGenome,
        firstCycle,
        initialCanon,
        lastCanon,
        transcript,
        offeredCounts,
        selectedCounts,
        needDecisions,
        needTranscript,
        needCanonical,
        fail
      );
    }

    if (
      typeof active !== "number" ||
      !Number.isInteger(active) ||
      active < 0 ||
      active >= adapter.players
    ) {
      return fail(
        "invalid_actor",
        "actor",
        `actor() returned invalid seat ${String(active)} at step ${step} (expected 0..${
          adapter.players - 1
        } or null).`,
        step,
        undefined,
        initialCanon,
        lastCanon
      );
    }

    let legalActions: readonly A[];
    try {
      legalActions = adapter.legal(state);
    } catch (err) {
      return fail(
        "exception",
        "legal",
        `legal() threw at step ${step}: ${err instanceof Error ? err.message : String(err)}`,
        step,
        err,
        initialCanon,
        lastCanon
      );
    }

    if (!Array.isArray(legalActions) || legalActions.length === 0) {
      return fail(
        "empty_legal_non_terminal",
        "legal",
        `legal() returned empty array at step ${step} while actor=${active} (non-terminal).`,
        step,
        undefined,
        initialCanon,
        lastCanon
      );
    }

    let legalKeys: string[];
    try {
      legalKeys = resolveActionKeys(state, legalActions, adapter.actionKey?.bind(adapter));
    } catch (err) {
      const kind: FailureKind =
        err instanceof DuplicateActionKeyError ? "duplicate_action_key" : "exception";
      return fail(
        kind,
        "actionKey",
        `actionKey resolution failed at step ${step}: ${
          err instanceof Error ? err.message : String(err)
        }`,
        step,
        err,
        initialCanon,
        lastCanon
      );
    }

    if (offeredCounts) {
      for (const k of legalKeys) {
        offeredCounts[k] = (offeredCounts[k] ?? 0) + 1;
      }
    }

    // If exact_decisions ran out of decisions before terminal, break to post-loop check
    if (req.policy_mode === "exact_decisions") {
      const decs = req.decisions ?? [];
      if (step >= decs.length) {
        break;
      }
    }

    let chosenIdx: number;
    if (req.policy_mode === "exact_decisions") {
      const dec = (req.decisions ?? [])[step];
      if (dec.actor !== active) {
        return {
          request_id: req.request_id,
          seed: req.seed,
          status: "incomplete",
          steps: step,
          outcome: null,
          winners: [],
          decisions: needDecisions ? decisions : undefined,
          initial_canonical_state: initialCanon,
          final_canonical_state: lastCanon,
          transcript: needTranscript ? transcript : undefined,
          failure: {
            kind: "invalid_actor",
            signature: `exact_actor_mismatch|step`,
            message: `ExactTrace actor mismatch at step ${step}: trace expected seat ${dec.actor}, engine has seat ${active}.`,
            step,
          },
        };
      }
      chosenIdx = resolveExactActionKey(legalKeys, dec.key);
      if (chosenIdx < 0) {
        return {
          request_id: req.request_id,
          seed: req.seed,
          status: "incomplete",
          steps: step,
          outcome: null,
          winners: [],
          decisions: needDecisions ? decisions : undefined,
          initial_canonical_state: initialCanon,
          final_canonical_state: lastCanon,
          transcript: needTranscript ? transcript : undefined,
          failure: {
            kind: "exception",
            signature: `exact_key_illegal|step`,
            message: `ExactTrace action key "${dec.key}" is not uniquely legal at step ${step}.`,
            step,
          },
        };
      }
    } else if (req.policy_mode === "genome") {
      const isControlled =
        huntMode === "solo" || huntMode === "cooperative_bound" || active === 0;
      if (isControlled) {
        const genome = req.genome ?? [];
        if (controlledCursor < genome.length) {
          chosenIdx = Math.abs(genome[controlledCursor]) % legalActions.length;
        } else {
          chosenIdx = rng.int(legalActions.length);
        }
        controlledGenome.push(chosenIdx);
        controlledCursor++;
      } else {
        chosenIdx = oppRng.int(legalActions.length);
      }
    } else {
      // uniform random
      chosenIdx = rng.int(legalActions.length);
    }

    const chosenKey = legalKeys[chosenIdx];
    if (selectedCounts) {
      selectedCounts[chosenKey] = (selectedCounts[chosenKey] ?? 0) + 1;
    }

    if (needTranscript) {
      transcript.push({
        step,
        actor: active,
        canonical_state: lastCanon,
        cycle_key: req.detect_cycles ? getCycleKeyStr(adapter, state) : undefined,
        sorted_legal_keys:
          req.evidence_level === "canonical_debug" ? [...legalKeys].sort() : undefined,
        chosen_key: chosenKey,
      });
    }

    if (needDecisions) {
      decisions.push({ actor: active, key: chosenKey });
    }

    try {
      state = applyStep(adapter, state, legalActions[chosenIdx]);
    } catch (err) {
      return fail(
        "exception",
        "step",
        `step() threw at step ${step} (key=${chosenKey}): ${
          err instanceof Error ? err.message : String(err)
        }`,
        step + 1,
        err,
        initialCanon,
        lastCanon
      );
    }

    stepsExecuted = step + 1;

    try {
      if (needCanonical) {
        lastCanon = getCanonicalStateStr(adapter, state);
      }
      if (req.detect_cycles && !firstCycle) {
        const ck = getCycleKeyStr(adapter, state);
        const prevStep = seenCycleKeys.get(ck);
        if (prevStep !== undefined) {
          firstCycle = {
            cycle_key: ck,
            start_step: prevStep,
            end_step: stepsExecuted,
            decisions: [...decisions],
          };
        } else {
          seenCycleKeys.set(ck, stepsExecuted);
        }
      }
    } catch (err) {
      return fail(
        "exception",
        "post_step_state",
        `State serialization threw after step ${step}: ${
          err instanceof Error ? err.message : String(err)
        }`,
        stepsExecuted,
        err,
        initialCanon,
        lastCanon
      );
    }
  }

  // Post-loop check (handles exact maxSteps win AND immediate empty legal() after final action!)
  let finalActor: number | null;
  try {
    finalActor = adapter.actor(state);
  } catch (err) {
    return fail(
      "exception",
      "actor",
      `actor() threw at step ${stepsExecuted}: ${err instanceof Error ? err.message : String(err)}`,
      stepsExecuted,
      err,
      initialCanon,
      lastCanon
    );
  }

  if (finalActor === null) {
    return finalizeTerminal(
      adapter,
      state,
      req,
      stepsExecuted,
      decisions,
      controlledGenome,
      firstCycle,
      initialCanon,
      lastCanon,
      transcript,
      offeredCounts,
      selectedCounts,
      needDecisions,
      needTranscript,
      needCanonical,
      fail
    );
  }

  if (
    typeof finalActor !== "number" ||
    !Number.isInteger(finalActor) ||
    finalActor < 0 ||
    finalActor >= adapter.players
  ) {
    return fail(
      "invalid_actor",
      "actor",
      `actor() returned invalid seat ${String(finalActor)} at step ${stepsExecuted}.`,
      stepsExecuted,
      undefined,
      initialCanon,
      lastCanon
    );
  }

  // Check if non-terminal state has empty legal() immediately after final step
  try {
    const finalLegal = adapter.legal(state);
    if (!Array.isArray(finalLegal) || finalLegal.length === 0) {
      return fail(
        "empty_legal_non_terminal",
        "legal",
        `legal() returned empty array at step ${stepsExecuted} while actor=${finalActor} (non-terminal).`,
        stepsExecuted,
        undefined,
        initialCanon,
        lastCanon
      );
    }
    if (needTranscript) {
      const finalKeys = resolveActionKeys(state, finalLegal, adapter.actionKey?.bind(adapter));
      transcript.push({
        step: stepsExecuted,
        actor: finalActor,
        canonical_state: lastCanon,
        sorted_legal_keys:
          req.evidence_level === "canonical_debug" ? [...finalKeys].sort() : undefined,
      });
    }
  } catch (err) {
    const kind: FailureKind =
      err instanceof DuplicateActionKeyError ? "duplicate_action_key" : "exception";
    return fail(
      kind,
      "legal",
      `post-step legal() failed at step ${stepsExecuted}: ${
        err instanceof Error ? err.message : String(err)
      }`,
      stepsExecuted,
      err,
      initialCanon,
      lastCanon
    );
  }

  // Only declare stall_limit if we actually exhausted max_steps!
  if (stepsExecuted >= req.max_steps) {
    return {
      request_id: req.request_id,
      seed: req.seed,
      status: "failure",
      steps: stepsExecuted,
      outcome: null,
      winners: [],
      controlled_genome: req.policy_mode === "genome" ? controlledGenome : undefined,
      decisions: needDecisions ? decisions : undefined,
      failure: {
        kind: "stall_limit",
        signature: `stall_limit|max_steps|#`,
        message: `Game exceeded max_steps=${req.max_steps} without reaching terminal state.`,
        step: stepsExecuted,
      },
      cycle: firstCycle,
      initial_canonical_state: initialCanon,
      final_canonical_state: lastCanon,
      transcript: needTranscript ? transcript : undefined,
      offered_counts: offeredCounts,
      selected_counts: selectedCounts,
    };
  }

  return {
    request_id: req.request_id,
    seed: req.seed,
    status: "incomplete",
    steps: stepsExecuted,
    outcome: null,
    winners: [],
    controlled_genome: req.policy_mode === "genome" ? controlledGenome : undefined,
    decisions: needDecisions ? decisions : undefined,
    cycle: firstCycle,
    initial_canonical_state: initialCanon,
    final_canonical_state: lastCanon,
    transcript: needTranscript ? transcript : undefined,
    offered_counts: offeredCounts,
    selected_counts: selectedCounts,
  };
}

function finalizeTerminal<S, A>(
  adapter: PortableAdapter<S, A>,
  state: S,
  req: EpisodeRequest,
  steps: number,
  decisions: ExactDecision[],
  controlledGenome: number[],
  firstCycle: EpisodeCycle | undefined,
  initialCanon: string | undefined,
  lastCanon: string | undefined,
  transcript: StepEvidence[],
  offeredCounts: Record<string, number> | undefined,
  selectedCounts: Record<string, number> | undefined,
  needDecisions: boolean,
  needTranscript: boolean,
  needCanonical: boolean,
  fail: (
    kind: FailureKind,
    phase: string,
    message: string,
    step: number,
    errForSig?: unknown,
    initCanon?: string,
    lastCanon?: string
  ) => EpisodeExecutionResult
): EpisodeExecutionResult {
  let out: Outcome | null;
  try {
    out = adapter.outcome(state);
  } catch (err) {
    return fail(
      "exception",
      "outcome",
      `outcome() threw at step ${steps}: ${err instanceof Error ? err.message : String(err)}`,
      steps,
      err,
      initialCanon,
      lastCanon
    );
  }
  const errMsg = validateOutcome(out, adapter.players);
  if (errMsg || !out) {
    return fail(
      "invalid_outcome",
      "outcome",
      errMsg ?? "Invalid terminal outcome.",
      steps,
      undefined,
      initialCanon,
      lastCanon
    );
  }
  if (needTranscript) {
    transcript.push({
      step: steps,
      actor: null,
      canonical_state: needCanonical ? lastCanon : undefined,
    });
  }
  return {
    request_id: req.request_id,
    seed: req.seed,
    status: "terminal",
    steps,
    outcome: out,
    winners: deriveWinners(out, adapter.players),
    controlled_genome: req.policy_mode === "genome" ? controlledGenome : undefined,
    decisions: needDecisions ? decisions : undefined,
    cycle: firstCycle,
    initial_canonical_state: initialCanon,
    final_canonical_state: lastCanon,
    transcript: needTranscript ? transcript : undefined,
    offered_counts: offeredCounts,
    selected_counts: selectedCounts,
  };
}
