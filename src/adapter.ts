import path from "node:path";
import { pathToFileURL } from "node:url";

export interface Outcome {
  /** Numeric scores per seat (length === adapter.players). */
  scores: number[];
  /** Optional explicit winning seat indices (0..players-1). */
  winners?: number[];
}

export type RandomnessMode = "deterministic" | "seeded" | "tape_driven";

/**
 * Core 6-method Metabreak Adapter Contract for 1..N sequential player games.
 * Supports BOTH mutable (`step` returns `void`) and functional (`step` returns new `S`).
 */
export interface CoreAdapter<S = unknown, A = unknown> {
  readonly name: string;
  readonly players: number;
  reset(seed: number): S;
  actor(state: S): number | null;
  legal(state: S): readonly A[];
  step(state: S, action: A): S | void;
  outcome(state: S): Outcome | null;
  fingerprint(state: S): string;
}

/**
 * Optional PortableAdapter capabilities required for cross-runtime `metabreak parity`
 * and richer cycle/catalog telemetry.
 */
export interface PortableAdapter<S = unknown, A = unknown> extends CoreAdapter<S, A> {
  /** Unique semantic key for an action (required for cross-runtime parity). */
  actionKey?(state: S, action: A): string;
  /** Structured canonical state containing all fields affecting future transitions/rewards (required for parity). */
  canonicalState?(state: S): unknown;
  /** Optional state projection key for cycle detection (defaults to fingerprint). */
  cycleKey?(state: S): string;
  /** Optional full catalog of action keys so unseen_actions can report truly never-offered actions. */
  actionCatalog?(): readonly string[];
  /** Randomness contract required for cross-runtime parity. */
  readonly randomness?: RandomnessMode;
}

/** Backwards-compatible alias for CoreAdapter / PortableAdapter. */
export type MetabreakAdapter<S = unknown, A = unknown> = PortableAdapter<S, A>;

export type FailureKind =
  | "exception"
  | "empty_legal_non_terminal"
  | "invalid_actor"
  | "invalid_outcome"
  | "duplicate_action_key"
  | "non_deterministic"
  | "stall_limit"
  | "protocol_error";

export type HuntModeLabel = "solo" | "cooperative_bound" | "vs_random";

export type TraceKind = FailureKind | "fastest_win" | "max_score" | "cycle";

export interface ExactDecision {
  actor: number;
  key: string;
}

export interface TraceArtifact {
  schema_version: "trace.v2";
  game: string;
  adapter_path: string;
  kind: TraceKind;
  mode?: HuntModeLabel;
  seed: number;
  decisions: ExactDecision[];
  message: string;
  steps: number;
  max_steps?: number;
  score?: number | null;
  winners?: number[];
  failure_signature?: string;
  cycle_key?: string;
  cycle_start_step?: number;
  cycle_end_step?: number;
}

export interface FailureRecord {
  id: string;
  kind: FailureKind;
  signature: string;
  message: string;
  seed: number;
  original_steps: number;
  shrunk_steps: number;
  decisions: ExactDecision[];
  trace_file: string;
}

export interface SeatTelemetry {
  seat: number;
  wins: number;
  ties: number;
  losses: number;
  decided_games: number;
  /** Strictly binomial win rate: wins / decided_games (ties reported separately). */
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
  score?: number | null;
  winners?: number[];
  cycle_key?: string;
  cycle_start_step?: number;
  cycle_end_step?: number;
  decisions: ExactDecision[];
  trace_file: string;
  message: string;
}

export interface ActionCoverageSummary {
  total_distinct_offered: number;
  total_distinct_selected: number;
  never_selected: string[];
  never_offered_from_catalog: string[] | null;
  rare_offered: Array<{ key: string; offered: number; selected: number; offer_rate: number }>;
  note: string;
}

export interface HuntReport {
  elapsed_ms: number;
  episodes_evaluated: number;
  generations: number;
  fastest_win: HuntFinding | null;
  max_score: HuntFinding | null;
  cycle: HuntFinding | null;
  action_coverage: ActionCoverageSummary | null;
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
    hunt_seconds?: number;
    max_steps: number;
    seed_start: number;
  };
  summary: {
    games_completed: number;
    total_steps: number;
    elapsed_ms: number;
    steps_per_sec: number;
    /** Total uncapped failures observed across all games. */
    failure_count: number;
    /** Number of shrunk witness traces stored in `failures[]`. */
    stored_failures: number;
    unique_failure_kinds: number;
    stall_count: number;
    stall_rate: number;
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

export function applyStep<S, A>(adapter: CoreAdapter<S, A>, state: S, action: A): S {
  const next = adapter.step(state, action);
  return next === undefined ? state : next;
}

export function validateAdapter(candidate: unknown, sourcePath: string): PortableAdapter {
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
  if (obj.randomness !== undefined) {
    if (
      obj.randomness !== "deterministic" &&
      obj.randomness !== "seeded" &&
      obj.randomness !== "tape_driven"
    ) {
      throw new Error(
        `Adapter at "${sourcePath}" has invalid randomness="${String(
          obj.randomness
        )}" (expected "deterministic" | "seeded" | "tape_driven").`
      );
    }
  }
  return candidate as PortableAdapter;
}

export async function loadAdapter(adapterPath: string): Promise<{
  adapter: PortableAdapter;
  resolvedPath: string;
}> {
  const resolvedPath = path.resolve(adapterPath);
  const url = pathToFileURL(resolvedPath).href;
  const mod = (await import(url)) as Record<string, unknown>;
  const raw = mod.default ?? mod.adapter ?? mod;
  const adapter = validateAdapter(raw, adapterPath);
  return { adapter, resolvedPath };
}
