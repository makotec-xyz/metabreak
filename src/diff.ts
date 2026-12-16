import type { CheckReport, FailureKind } from "./adapter.js";
import { round4 } from "./stats.js";

export interface ReportDiff {
  game_base: string;
  game_head: string;
  failure_count_delta: number;
  stall_count_delta: number;
  stall_rate_delta: number;
  determinism_changed: "unchanged" | "fixed" | "regressed";
  new_failure_kinds: FailureKind[];
  fixed_failure_kinds: FailureKind[];
  hunt_deltas: {
    fastest_win_steps_delta: number | null;
    max_score_delta: number | null;
    cycle_status: "unchanged_none" | "unchanged_present" | "introduced" | "fixed";
  };
  verdict: "clean" | "improved" | "regressed" | "mixed";
}

export function diffReports(base: CheckReport, head: CheckReport): ReportDiff {
  const baseKinds = new Set(base.failures.map((f) => f.kind));
  const headKinds = new Set(head.failures.map((f) => f.kind));

  const new_failure_kinds = [...headKinds].filter((k) => !baseKinds.has(k));
  const fixed_failure_kinds = [...baseKinds].filter((k) => !headKinds.has(k));

  const failure_count_delta = head.summary.failure_count - base.summary.failure_count;
  const stall_count_delta = head.summary.stall_count - base.summary.stall_count;
  const baseStallRate =
    base.summary.stall_rate ??
    (base.summary.games_completed > 0 ? base.summary.stall_count / base.summary.games_completed : 0);
  const headStallRate =
    head.summary.stall_rate ??
    (head.summary.games_completed > 0 ? head.summary.stall_count / head.summary.games_completed : 0);
  const stall_rate_delta = round4(headStallRate - baseStallRate);

  let determinism_changed: ReportDiff["determinism_changed"] = "unchanged";
  if (base.determinism.passed && !head.determinism.passed) {
    determinism_changed = "regressed";
  } else if (!base.determinism.passed && head.determinism.passed) {
    determinism_changed = "fixed";
  }

  const baseWin = base.hunt?.fastest_win?.steps ?? null;
  const headWin = head.hunt?.fastest_win?.steps ?? null;
  const fastest_win_steps_delta =
    baseWin !== null && headWin !== null ? headWin - baseWin : null;

  const baseScore = base.hunt?.max_score?.score ?? null;
  const headScore = head.hunt?.max_score?.score ?? null;
  const rawScoreDelta =
    baseScore !== null && headScore !== null ? headScore - baseScore : null;
  const max_score_delta =
    rawScoreDelta !== null && Number.isFinite(rawScoreDelta) ? rawScoreDelta : null;

  const baseCycle = Boolean(base.hunt?.cycle);
  const headCycle = Boolean(head.hunt?.cycle);
  let cycle_status: ReportDiff["hunt_deltas"]["cycle_status"] = "unchanged_none";
  if (!baseCycle && headCycle) cycle_status = "introduced";
  else if (baseCycle && !headCycle) cycle_status = "fixed";
  else if (baseCycle && headCycle) cycle_status = "unchanged_present";

  const hasRegression =
    new_failure_kinds.length > 0 ||
    failure_count_delta > 0 ||
    stall_count_delta > 0 ||
    stall_rate_delta > 0.005 ||
    determinism_changed === "regressed" ||
    cycle_status === "introduced";

  const hasImprovement =
    fixed_failure_kinds.length > 0 ||
    failure_count_delta < 0 ||
    stall_count_delta < 0 ||
    determinism_changed === "fixed" ||
    cycle_status === "fixed";

  let verdict: ReportDiff["verdict"] = "clean";
  if (hasRegression && hasImprovement) verdict = "mixed";
  else if (hasRegression) verdict = "regressed";
  else if (hasImprovement) verdict = "improved";

  return {
    game_base: base.game,
    game_head: head.game,
    failure_count_delta,
    stall_count_delta,
    stall_rate_delta,
    determinism_changed,
    new_failure_kinds,
    fixed_failure_kinds,
    hunt_deltas: {
      fastest_win_steps_delta,
      max_score_delta,
      cycle_status,
    },
    verdict,
  };
}
