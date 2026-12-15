#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import {
  type CheckReport,
  type TraceArtifact,
  loadAdapter,
} from "./adapter.js";
import { runCheck } from "./check.js";
import { diffReports } from "./diff.js";
import { runHunt } from "./hunt.js";
import {
  countBreaksHunted,
  renderBalanceCardHtml,
  renderBalanceCardSvg,
  renderDiffSummary,
  renderTerminalSummary,
} from "./render.js";
import { replayTrace } from "./replay.js";

function printHelp(): void {
  console.log(`metabreak — Adversarial check, existence-proof hunting & deterministic replay for 1..N strategy games

Usage:
  metabreak init [file]                       Scaffold a starter 6-method game adapter (.ts)
  metabreak check <adapter> [options]         Run seeded invariant, determinism & random-play telemetry checks
  metabreak hunt <adapter> [options]          Hunt existence proofs (fastest_win, max_score, cycle, unseen_actions)
  metabreak replay <trace.json> [options]     Deterministically replay and verify a saved trace
  metabreak diff <base.json> <head.json>      Compare two check-report.v1.json files

Options (check / hunt):
  --games <N>          Max games for check (default: 500)
  --seconds <S>        Time budget in seconds (default: 3)
  --max-steps <M>      Max steps per game (default: 200 for check, 120 for hunt)
  --seed <N>           Starting seed (default: 1)
  --mode <M>           2P+ hunt mode: vs_random | cooperative (default: vs_random; 1P is always solo)
  --out <DIR>          Output directory (default: .metabreak)
  --json               Emit raw JSON to stdout (diff / replay)
  --adapter <PATH>     Override adapter path during replay
  --fail-on-regression Exit code 1 if diff verdict is regressed or mixed
`);
}

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith("--")) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function numFlag(flags: Record<string, string | boolean>, key: string, fallback: number): number {
  const raw = flags[key];
  if (typeof raw !== "string") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new Error(`Flag --${key} must be a positive number, got "${raw}".`);
  }
  return parsed;
}

function writeReportArtifacts(report: CheckReport, outDir: string): void {
  const tracesDir = path.join(outDir, "traces");
  fs.mkdirSync(tracesDir, { recursive: true });

  // Write failure traces
  for (const f of report.failures) {
    const artifact: TraceArtifact = {
      schema_version: "trace.v1",
      game: report.game,
      adapter_path: report.adapter_path,
      kind: f.kind,
      seed: f.seed,
      actions: f.actions,
      message: f.message,
      steps: f.shrunk_steps,
    };
    fs.writeFileSync(path.join(outDir, f.trace_file), JSON.stringify(artifact, null, 2) + "\n");
  }

  // Write hunt traces
  if (report.hunt) {
    const findings = [report.hunt.fastest_win, report.hunt.max_score, report.hunt.cycle];
    for (const h of findings) {
      if (!h) continue;
      const artifact: TraceArtifact = {
        schema_version: "trace.v1",
        game: report.game,
        adapter_path: report.adapter_path,
        kind: h.kind,
        mode: h.mode,
        seed: h.seed,
        actions: h.actions,
        message: h.message,
        steps: h.steps,
        score: h.score,
        winners: h.winners,
        cycle_fingerprint: h.cycle_fingerprint,
        cycle_start_step: h.cycle_start_step,
        cycle_end_step: h.cycle_end_step,
      };
      fs.writeFileSync(path.join(outDir, h.trace_file), JSON.stringify(artifact, null, 2) + "\n");
    }
  }

  report.summary.breaks_hunted = countBreaksHunted(report);

  fs.writeFileSync(
    path.join(outDir, "check-report.v1.json"),
    JSON.stringify(report, null, 2) + "\n"
  );
  fs.writeFileSync(
    path.join(outDir, "balance-card.html"),
    renderBalanceCardHtml(report, outDir)
  );
  fs.writeFileSync(
    path.join(outDir, "balance-card.svg"),
    renderBalanceCardSvg(report, outDir)
  );
}

const STARTER_TEMPLATE = `import type { MetabreakAdapter, Outcome } from "metabreak";

interface GameState {
  turn: number;
  hp: number;
  score: number;
  seed: number;
}

type Action = "attack" | "defend" | "focus";

const adapter: MetabreakAdapter<GameState, Action> = {
  name: "My Strategy Game",
  players: 1,
  reset(seed: number): GameState {
    return { turn: 0, hp: 10, score: 0, seed };
  },
  actor(state: GameState): number | null {
    return state.turn >= 10 || state.hp <= 0 ? null : 0;
  },
  legal(_state: GameState): readonly Action[] {
    return ["attack", "defend", "focus"];
  },
  step(state: GameState, action: Action): void {
    state.turn += 1;
    if (action === "attack") state.score += 2;
    else if (action === "focus") state.score += 1;
    else state.hp += 1;
  },
  outcome(state: GameState): Outcome | null {
    if (this.actor(state) !== null) return null;
    return { scores: [state.score], winners: state.score >= 12 ? [0] : [] };
  },
  fingerprint(state: GameState): string {
    return \`t=\${state.turn}|hp=\${state.hp}|s=\${state.score}\`;
  },
};

export default adapter;
`;

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    printHelp();
    return;
  }

  const cmd = argv[0];
  const { positional, flags } = parseArgs(argv.slice(1));

  if (cmd === "init") {
    const target = positional[0] ?? "game.adapter.ts";
    const abs = path.resolve(target);
    if (fs.existsSync(abs) && !flags.force) {
      throw new Error(`File already exists: ${target} (pass --force to overwrite).`);
    }
    fs.writeFileSync(abs, STARTER_TEMPLATE);
    console.log(`Created starter adapter: ${target}`);
    console.log(`Next: metabreak check ${target} && metabreak hunt ${target}`);
    return;
  }

  if (cmd === "check") {
    const adapterPath = positional[0];
    if (!adapterPath) throw new Error("Usage: metabreak check <adapter> [options]");
    const outDir = typeof flags.out === "string" ? flags.out : ".metabreak";
    const { adapter } = await loadAdapter(adapterPath);

    const report = runCheck(adapter, {
      adapterPath,
      maxGames: Math.floor(numFlag(flags, "games", 500)),
      maxSeconds: numFlag(flags, "seconds", 3),
      maxSteps: Math.floor(numFlag(flags, "max-steps", 200)),
      seedStart: Math.floor(numFlag(flags, "seed", 1)),
    });

    writeReportArtifacts(report, outDir);
    console.log(renderTerminalSummary(report, outDir));
    return;
  }

  if (cmd === "hunt") {
    const adapterPath = positional[0];
    if (!adapterPath) throw new Error("Usage: metabreak hunt <adapter> [options]");
    const outDir = typeof flags.out === "string" ? flags.out : ".metabreak";
    const { adapter } = await loadAdapter(adapterPath);

    const modeFlag = typeof flags.mode === "string" ? flags.mode : "vs_random";
    const multiplayerMode =
      modeFlag === "cooperative" || modeFlag === "cooperative_bound"
        ? "cooperative_bound"
        : "vs_random";

    const seconds = numFlag(flags, "seconds", 2);
    const maxSteps = Math.floor(numFlag(flags, "max-steps", 120));
    const seedStart = Math.floor(numFlag(flags, "seed", 1));

    // Run a quick baseline check (or merge existing report if present) so hunt emits a complete check-report.v1.json + cards
    const report = runCheck(adapter, {
      adapterPath,
      maxGames: Math.floor(numFlag(flags, "games", 100)),
      maxSeconds: Math.min(1, seconds),
      maxSteps,
      seedStart,
    });

    report.hunt = runHunt(adapter, {
      maxSeconds: seconds,
      maxSteps,
      seedStart,
      multiplayerMode,
    });

    writeReportArtifacts(report, outDir);
    console.log(renderTerminalSummary(report, outDir));
    return;
  }

  if (cmd === "replay") {
    const tracePath = positional[0];
    if (!tracePath) throw new Error("Usage: metabreak replay <trace.json> [--adapter PATH]");
    const raw = JSON.parse(fs.readFileSync(path.resolve(tracePath), "utf8")) as TraceArtifact;
    const adapterPath = typeof flags.adapter === "string" ? flags.adapter : raw.adapter_path;
    const { adapter } = await loadAdapter(adapterPath);
    const res = replayTrace(adapter, raw);

    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`METABREAK REPLAY · ${raw.game} [${raw.kind}] seed=${raw.seed}`);
      console.log(`  status: ${res.reproduced ? "REPRODUCED" : "NOT REPRODUCED"} — ${res.reason}`);
      console.log(`  init fingerprint: ${res.initialFingerprint}`);
      for (const step of res.logs) {
        console.log(
          `    #${String(step.step).padStart(2, "0")} seat=${step.actor} idx=${step.actionIndex} action=${step.actionLabel} -> ${step.fingerprint}`
        );
      }
      if (res.outcome) {
        console.log(`  outcome: scores=${JSON.stringify(res.outcome.scores)} winners=${JSON.stringify(res.outcome.winners ?? [])}`);
      }
    }
    if (!res.reproduced) process.exitCode = 1;
    return;
  }

  if (cmd === "diff") {
    const basePath = positional[0];
    const headPath = positional[1];
    if (!basePath || !headPath) {
      throw new Error("Usage: metabreak diff <base-report.json> <head-report.json>");
    }
    const base = JSON.parse(fs.readFileSync(path.resolve(basePath), "utf8")) as CheckReport;
    const head = JSON.parse(fs.readFileSync(path.resolve(headPath), "utf8")) as CheckReport;
    const d = diffReports(base, head);
    if (flags.json) {
      console.log(JSON.stringify(d, null, 2));
    } else {
      console.log(renderDiffSummary(d));
    }
    if (flags["fail-on-regression"] && (d.verdict === "regressed" || d.verdict === "mixed")) {
      process.exitCode = 1;
    }
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run "metabreak --help" for usage.`);
}

main().catch((err) => {
  console.error(`metabreak error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
