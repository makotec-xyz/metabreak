import type {
  ExactDecision,
  FailureKind,
  HuntModeLabel,
  Outcome,
  RandomnessMode,
} from "./adapter.js";

export const PROTOCOL_VERSION = "1" as const;

export type EvidenceLevel = "summary" | "witness" | "transcript" | "canonical_debug";

export type EpisodePolicyMode = "random" | "genome" | "exact_decisions";

export interface EpisodeRequest {
  request_id: string;
  seed: number;
  max_steps: number;
  policy_mode: EpisodePolicyMode;
  evidence_level: EvidenceLevel;
  /** Optional RNG seed for random actions (defaults to mixSeed(seed, 0x9e3779b9)). */
  rng_seed?: number;
  /** Optional RNG seed for uncontrolled seats in multiplayer vs_random hunt. */
  opp_rng_seed?: number;
  /** For genome mode: controlled seat mode ('solo' | 'vs_random' | 'cooperative_bound'). */
  hunt_mode?: HuntModeLabel;
  /** For genome mode: action indices applied on controlled seats. */
  genome?: number[];
  /** For exact_decisions mode: strict semantic decisions resolved with exact count === 1. */
  decisions?: ExactDecision[];
  /** Whether to collect offered/selected action counts. */
  collect_action_counts?: boolean;
  /** Whether to detect cycles via cycleKey/fingerprint. */
  detect_cycles?: boolean;
}

export interface StepEvidence {
  step: number;
  actor: number | null;
  canonical_state?: string;
  cycle_key?: string;
  sorted_legal_keys?: string[];
  chosen_key?: string;
}

export interface EpisodeFailure {
  kind: FailureKind;
  signature: string;
  message: string;
  step: number;
}

export interface EpisodeCycle {
  cycle_key: string;
  start_step: number;
  end_step: number;
  decisions: ExactDecision[];
}

export interface EpisodeExecutionResult {
  request_id: string;
  seed: number;
  status: "terminal" | "failure" | "incomplete";
  steps: number;
  outcome: Outcome | null;
  winners: number[];
  /** Controlled-seat genome actually executed (for hunt mutation). */
  controlled_genome?: number[];
  decisions?: ExactDecision[];
  failure?: EpisodeFailure;
  cycle?: EpisodeCycle;
  initial_canonical_state?: string;
  final_canonical_state?: string;
  transcript?: StepEvidence[];
  offered_counts?: Record<string, number>;
  selected_counts?: Record<string, number>;
}

export interface WorkerCapabilities {
  name: string;
  players: number;
  has_action_key: boolean;
  has_canonical_state: boolean;
  has_cycle_key: boolean;
  has_action_catalog: boolean;
  action_catalog?: string[];
  randomness: RandomnessMode | null;
  protocol_version: string;
  supports_rng_self_test?: boolean;
}

export interface RngVectorResult {
  seed: number;
  words: number[];
  n1_no_draw_ok: boolean;
}

export type WorkerToHostMessage =
  | {
      type: "hello";
      nonce: string;
      protocol_version: string;
      capabilities: WorkerCapabilities;
    }
  | {
      type: "episode_result";
      batch_id: string;
      request_id: string;
      result: EpisodeExecutionResult;
    }
  | {
      type: "batch_done";
      batch_id: string;
      cancelled?: boolean;
    }
  | {
      type: "rng_test_result";
      vectors: RngVectorResult[];
    }
  | {
      type: "error";
      batch_id?: string;
      message: string;
    };

export type HostToWorkerMessage =
  | { type: "ready" }
  | { type: "run_batch"; batch_id: string; requests: EpisodeRequest[] }
  | { type: "cancel"; batch_id: string }
  | { type: "rng_test"; seeds: number[] }
  | { type: "shutdown" };

export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}
