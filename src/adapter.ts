import path from "node:path";
import { pathToFileURL } from "node:url";

export interface Outcome {
  /** Numeric scores per seat (length === adapter.players). */
  scores: number[];
  /** Optional explicit winning seat indices (0..players-1). */
  winners?: number[];
}

/**
 * Minimal 6-method Metabreak Adapter Contract for 1..N sequential player games.
 * Supports BOTH mutable (`step` mutates `state` and returns `void`) and
 * functional (`step` returns a new state `S`) implementations.
 *
 * Deterministic replay uses ONLY `seed + number[]` (indices into `legal(state)`),
 * requiring zero snapshotting.
 */
export interface MetabreakAdapter<S = unknown, A = unknown> {
  /** Human-readable game name. */
  readonly name: string;
  /** Number of sequential players (1 for solo roguelikes/deckbuilders, 2..N for multiplayer). */
  readonly players: number;
  /** Initialize a fresh deterministic game state for the given integer seed. */
  reset(seed: number): S;
  /** Active seat index (0..players-1), or null when the game has reached a terminal state. */
  actor(state: S): number | null;
  /** Deterministic ordered list of legal actions for the active actor. */
  legal(state: S): readonly A[];
  /** Apply `action` to `state`. May mutate in place (returning void) or return a new state. */
  step(state: S, action: A): S | void;
  /** Terminal outcome `{ scores, winners? }`, or null while the game is still in progress. */
  outcome(state: S): Outcome | null;
  /** Deterministic string fingerprint of game state (for determinism checks and cycle detection). */
  fingerprint(state: S): string;
}

export type FailureKind =
  | "exception"
  | "empty_legal_non_terminal"
  | "invalid_actor"
  | "invalid_outcome"
  | "non_deterministic"
  | "stall_limit";

export type HuntModeLabel = "solo" | "cooperative_bound" | "vs_random";

export type TraceKind = FailureKind | "fastest_win" | "max_score" | "cycle";

export interface TraceArtifact {
  schema_version: "trace.v1";
  game: string;
  adapter_path: string;
  kind: TraceKind;
  mode?: HuntModeLabel;
  seed: number;
  actions: number[];
  message: string;
  steps: number;
  score?: number;
  winners?: number[];
  cycle_fingerprint?: string;
  cycle_start_step?: number;
  cycle_end_step?: number;
}

export interface FailureRecord {
  id: string;
  kind: FailureKind;
  message: string;
  seed: number;
  original_steps: number;
  shrunk_steps: number;
  actions: number[];
  trace_file: string;
}

export interface SeatTelemetry {
  seat: number;
  wins: number;
  decided_games: number;
  win_rate: number;
  ci_95: [number, number];
  ci_method: "wilson_95";
  insufficient_evidence: boolean;
}

export interface HuntFinding {
  kind: "fastest_win" | "max_score" | "cycle";
  mode?: HuntModeLabel;
  seed: number;
  steps: number;
  score?: number;
  winners?: number[];
  cycle_fingerprint?: string;
  cycle_start_step?: number;
  cycle_end_step?: number;
  actions: number[];
  trace_file: string;
  message: string;
}

export interface UnseenActionsSummary {
  total_distinct_seen: number;
  sampled_labels: string[];
  rare_actions: Array<{ label: string; count: number; rate: number }>;
  note: string;
}

export interface HuntReport {
  elapsed_ms: number;
  episodes_evaluated: number;
  fastest_win: HuntFinding | null;
  max_score: HuntFinding | null;
  cycle: HuntFinding | null;
  unseen_actions: UnseenActionsSummary | null;
}

export interface CheckReport {
  schema_version: "check-report.v1";
  generated_at: string;
  game: string;
  adapter_path: string;
  players: number;
  budget: {
    max_games: number;
    max_seconds: number;
    max_steps: number;
    seed_start: number;
  };
  summary: {
    games_completed: number;
    total_steps: number;
    elapsed_ms: number;
    steps_per_sec: number;
    failure_count: number;
    unique_failure_kinds: number;
    stall_count: number;
    avg_steps: number;
    p95_steps: number;
    breaks_hunted: number;
  };
  determinism: {
    checked_games: number;
    passed: boolean;
    mismatches: number;
  };
  telemetry_disclaimer: "random-play telemetry — not a strategic balance verdict";
  seat_telemetry: SeatTelemetry[];
  failures: FailureRecord[];
  hunt: HuntReport | null;
}

/** Applies a step supporting both functional (returns S) and mutable (returns void) adapters. */
export function applyStep<S, A>(adapter: MetabreakAdapter<S, A>, state: S, action: A): S {
  const next = adapter.step(state, action);
  return next === undefined ? state : next;
}

export function formatActionLabel(action: unknown): string {
  if (typeof action === "string") return action;
  if (typeof action === "number" || typeof action === "boolean") return String(action);
  if (action && typeof action === "object") {
    const obj = action as Record<string, unknown>;
    if (typeof obj.label === "string") return obj.label;
    if (typeof obj.type === "string") {
      return typeof obj.id === "string" || typeof obj.id === "number"
        ? `${obj.type}:${obj.id}`
        : obj.type;
    }
    try {
      return JSON.stringify(action);
    } catch {
      return String(action);
    }
  }
  return String(action);
}

export function validateAdapter(candidate: unknown, sourcePath: string): MetabreakAdapter {
  if (!candidate || typeof candidate !== "object") {
    throw new Error(`Adapter at "${sourcePath}" must export an object (default or named 'adapter').`);
  }
  const obj = candidate as Record<string, unknown>;
  if (typeof obj.name !== "string" || obj.name.trim().length === 0) {
    throw new Error(`Adapter at "${sourcePath}" is missing a non-empty string 'name'.`);
  }
  if (typeof obj.players !== "number" || !Number.isInteger(obj.players) || obj.players < 1) {
    throw new Error(`Adapter at "${sourcePath}" must define integer 'players' >= 1.`);
  }
  const requiredMethods = ["reset", "actor", "legal", "step", "outcome", "fingerprint"] as const;
  for (const m of requiredMethods) {
    if (typeof obj[m] !== "function") {
      throw new Error(`Adapter at "${sourcePath}" is missing required method '${m}()'.`);
    }
  }
  return candidate as MetabreakAdapter;
}

export async function loadAdapter(adapterPath: string): Promise<{
  adapter: MetabreakAdapter;
  resolvedPath: string;
}> {
  const resolvedPath = path.resolve(adapterPath);
  const url = pathToFileURL(resolvedPath).href;
  const mod = (await import(url)) as Record<string, unknown>;
  const raw = mod.default ?? mod.adapter ?? mod;
  const adapter = validateAdapter(raw, adapterPath);
  return { adapter, resolvedPath };
}
