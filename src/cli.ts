#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { type CheckReport, type TraceArtifact, loadAdapter } from "./adapter.js";
import { runCheck } from "./check.js";
import { demoDeckbuilderAdapter } from "./demo-adapter.js";
import { diffReports } from "./diff.js";
import {
  type EpisodeExecutor,
  LocalEpisodeExecutor,
  RemoteWorkerExecutor,
} from "./executor.js";
import { runHunt } from "./hunt.js";
import { runMcpServer } from "./mcp.js";
import { runParity } from "./parity.js";
import {
  countBreaksHunted,
  renderBalanceCardHtml,
  renderBalanceCardSvg,
  renderDiffSummary,
  renderParitySummary,
  renderTerminalSummary,
  renderVerifyWorkerSummary,
} from "./render.js";
import { replayTrace } from "./replay.js";
import { type VerifyWorkerMode, verifyWorker } from "./verify-worker.js";

function printHelp(): void {
  console.log(`metabreak — Adversarial check, existence-proof hunting, replay & differential parity for 1..N strategy games

Usage:
  metabreak demo [--out DIR]                               Run bundled 1P deckbuilder demo (check + hunt + replay)
  metabreak mcp                                            Start zero-dep local stdio MCP server (JSON-RPC 2.0)
  metabreak init [file]                                    Scaffold a starter 6-method game adapter (.ts)
  metabreak check <adapter | --cmd CMD> [options]          Run invariant, determinism & random-play telemetry checks
  metabreak hunt <adapter | --cmd CMD> [options]           Generational hunt (fastest_win, max_score, cycle, coverage)
  metabreak replay <trace.json> --adapter <P> | --cmd <C>  Deterministically replay an ExactTrace v2 file
  metabreak diff <base.json> <head.json> [options]         Compare two check-report.v1.json files
  metabreak parity --authoritative <T> --accelerator <T>   Differential parity check (supports file paths or cmd:...)
  metabreak verify-worker --cmd <CMD> [options]            Certify an external worker (protocol + fixture modes)

Options:
  --cmd <CMD>          Use a remote Protocol v1 worker command instead of a local JS/TS adapter
  --games <N>          Max games (default: 500 for check, 50 for parity)
  --seconds <S>        Time budget in seconds (default: 3)
  --max-steps <M>      Max steps per game (default: 200 for check, 120 for hunt)
  --seed <N>           Starting seed (default: 1)
  --mode <M>           Hunt 2P+ mode: vs_random | cooperative; verify-worker mode: protocol | fixture | both
  --fixture <PATH>     Reference JS/TS fixture adapter for verify-worker fixture mode
  --out <DIR>          Output directory (default: .metabreak)
  --json               Emit raw JSON to stdout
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

async function openTarget(spec: string): Promise<{ executor: EpisodeExecutor; label: string }> {
  if (spec === "builtin:demo") {
    return { executor: new LocalEpisodeExecutor(demoDeckbuilderAdapter), label: "builtin:demo" };
  }
  if (spec.startsWith("cmd:")) {
    const cmd = spec.slice(4).trim();
    const executor = await RemoteWorkerExecutor.connect({ command: cmd });
    return { executor, label: spec };
  }
  const { adapter } = await loadAdapter(spec);
  return { executor: new LocalEpisodeExecutor(adapter), label: spec };
}

function writeReportArtifacts(report: CheckReport, outDir: string): void {
  const tracesDir = path.join(outDir, "traces");
  fs.mkdirSync(tracesDir, { recursive: true });

  for (const f of report.failures) {
    const artifact: TraceArtifact = {
      schema_version: "trace.v2",
      game: report.game,
      adapter_path: report.adapter_path,
      kind: f.kind,
      seed: f.seed,
      decisions: f.decisions,
      message: f.message,
      steps: f.shrunk_steps,
      max_steps: report.budget.max_steps,
      failure_signature: f.signature,
    };
    fs.writeFileSync(path.join(outDir, f.trace_file), JSON.stringify(artifact, null, 2) + "\n");
  }

  if (report.hunt) {
    const findings = [report.hunt.fastest_win, report.hunt.max_score, report.hunt.cycle];
    for (const h of findings) {
      if (!h) continue;
      const artifact: TraceArtifact = {
        schema_version: "trace.v2",
        game: report.game,
        adapter_path: report.adapter_path,
        kind: h.kind,
        mode: h.mode,
        seed: h.seed,
        decisions: h.decisions,
        message: h.message,
        steps: h.steps,
        score: h.score ?? null,
        winners: h.winners,
        cycle_key: h.cycle_key,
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
  fs.writeFileSync(path.join(outDir, "balance-card.html"), renderBalanceCardHtml(report, outDir));
  fs.writeFileSync(path.join(outDir, "balance-card.svg"), renderBalanceCardSvg(report, outDir));
}

const STARTER_TEMPLATE = `import type { CoreAdapter, Outcome } from "metabreak";

interface GameState {
  turn: number;
  hp: number;
  score: number;
  seed: number;
}

type Action = "attack" | "defend" | "focus";

const adapter: CoreAdapter<GameState, Action> = {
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

  // Isolate stdout from user adapter console.log / process.stdout.write whenever --json is set!
  const rawStdoutWrite = process.stdout.write.bind(process.stdout);
  if (flags.json && cmd !== "mcp") {
    const redirectToStderr = (chunk: string | Uint8Array): boolean => process.stderr.write(chunk);
    process.stdout.write = redirectToStderr as typeof process.stdout.write;
    console.log = (...items: unknown[]) => {
      process.stderr.write(items.map(String).join(" ") + "\n");
    };
  }
  const writeJson = (obj: unknown): void => {
    rawStdoutWrite(JSON.stringify(obj, null, 2) + "\n");
  };

  if (cmd === "mcp") {
    await runMcpServer();
    return;
  }

  if (cmd === "demo") {
    const outDir = typeof flags.out === "string" ? flags.out : ".metabreak-demo";
    const executor = new LocalEpisodeExecutor(demoDeckbuilderAdapter);
    try {
      const report = await runCheck(executor, {
        adapterPath: "builtin:demo",
        maxGames: 200,
        maxSeconds: 2,
        maxSteps: 120,
        seedStart: 1,
      });
      report.hunt = await runHunt(executor, {
        maxSeconds: 1,
        maxSteps: 80,
        seedStart: 1,
      });
      writeReportArtifacts(report, outDir);

      const targetFinding = report.hunt.cycle ?? report.hunt.fastest_win;
      let replayRes = null;
      if (targetFinding) {
        const tracePath = path.join(outDir, targetFinding.trace_file);
        const trace = JSON.parse(fs.readFileSync(tracePath, "utf8")) as TraceArtifact;
        replayRes = await replayTrace(executor, trace);
      }

      if (flags.json) {
        writeJson({ report, demo_replay: replayRes });
      } else {
        console.log(renderTerminalSummary(report, outDir));
        if (targetFinding && replayRes) {
          console.log("");
          console.log(`DEMO REPLAY · [${targetFinding.kind}] seed=${targetFinding.seed}`);
          console.log(`  status: ${replayRes.verdict} — ${replayRes.reason}`);
          for (const step of replayRes.transcript) {
            if (step.chosen_key !== undefined) {
              console.log(
                `    #${String(step.step).padStart(2, "0")} seat=${step.actor} key=${step.chosen_key}`
              );
            }
          }
        }
        console.log(
          `\nOpen ${outDir}/balance-card.svg or ${outDir}/balance-card.html to inspect the Tactical Receipt.`
        );
      }
    } finally {
      await executor.close();
    }
    return;
  }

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
    const spec =
      typeof flags.cmd === "string" ? `cmd:${flags.cmd}` : positional[0];
    if (!spec) throw new Error("Usage: metabreak check <adapter | --cmd CMD> [options]");
    const outDir = typeof flags.out === "string" ? flags.out : ".metabreak";
    const { executor, label } = await openTarget(spec);
    try {
      const report = await runCheck(executor, {
        adapterPath: label,
        maxGames: Math.floor(numFlag(flags, "games", 500)),
        maxSeconds: numFlag(flags, "seconds", 3),
        maxSteps: Math.floor(numFlag(flags, "max-steps", 200)),
        seedStart: Math.floor(numFlag(flags, "seed", 1)),
      });
      writeReportArtifacts(report, outDir);
      if (flags.json) {
        writeJson(report);
      } else {
        console.log(renderTerminalSummary(report, outDir));
      }
    } finally {
      await executor.close();
    }
    return;
  }

  if (cmd === "hunt") {
    const spec =
      typeof flags.cmd === "string" ? `cmd:${flags.cmd}` : positional[0];
    if (!spec) throw new Error("Usage: metabreak hunt <adapter | --cmd CMD> [options]");
    const outDir = typeof flags.out === "string" ? flags.out : ".metabreak";
    const modeFlag = typeof flags.mode === "string" ? flags.mode : "vs_random";
    const multiplayerMode =
      modeFlag === "cooperative" || modeFlag === "cooperative_bound"
        ? "cooperative_bound"
        : "vs_random";
    const seconds = numFlag(flags, "seconds", 2);
    const maxSteps = Math.floor(numFlag(flags, "max-steps", 120));
    const seedStart = Math.floor(numFlag(flags, "seed", 1));

    const { executor, label } = await openTarget(spec);
    try {
      const report = await runCheck(executor, {
        adapterPath: label,
        maxGames: Math.floor(numFlag(flags, "games", 100)),
        maxSeconds: Math.min(1, seconds),
        maxSteps,
        seedStart,
      });
      report.budget.hunt_seconds = seconds;
      report.hunt = await runHunt(executor, {
        maxSeconds: seconds,
        maxSteps,
        seedStart,
        multiplayerMode,
      });
      writeReportArtifacts(report, outDir);
      if (flags.json) {
        writeJson(report);
      } else {
        console.log(renderTerminalSummary(report, outDir));
      }
    } finally {
      await executor.close();
    }
    return;
  }

  if (cmd === "replay") {
    const tracePath = positional[0];
    if (!tracePath) {
      throw new Error("Usage: metabreak replay <trace.json> --adapter <PATH> | --cmd <CMD>");
    }
    // P0.2 security lock: NEVER auto-execute untrusted `adapter_path` from a trace JSON!
    // Require explicit trusted `--adapter` or `--cmd`; embedded `adapter_path` is display metadata only.
    const spec =
      typeof flags.cmd === "string"
        ? `cmd:${flags.cmd}`
        : typeof flags.adapter === "string"
        ? flags.adapter
        : null;
    if (!spec) {
      throw new Error(
        "metabreak replay requires an explicit trusted --adapter <PATH> or --cmd <CMD> (embedded trace adapter_path is never auto-executed)."
      );
    }
    const raw = JSON.parse(fs.readFileSync(path.resolve(tracePath), "utf8")) as TraceArtifact;

    const { executor } = await openTarget(spec);
    try {
      const res = await replayTrace(executor, raw);
      if (flags.json) {
        writeJson(res);
      } else {
        console.log(`METABREAK REPLAY · ${raw.game} [${raw.kind}] seed=${raw.seed}`);
        console.log(`  status: ${res.verdict} — ${res.reason}`);
        console.log(`  init state: ${res.initialCanonicalState}`);
        for (const step of res.transcript) {
          if (step.chosen_key !== undefined) {
            console.log(
              `    #${String(step.step).padStart(2, "0")} seat=${step.actor} key=${step.chosen_key}`
            );
          }
        }
        if (res.outcome) {
          console.log(
            `  outcome: scores=${JSON.stringify(res.outcome.scores)} winners=${JSON.stringify(
              res.outcome.winners ?? []
            )}`
          );
        }
      }
      if (!res.reproduced) process.exitCode = 1;
    } finally {
      await executor.close();
    }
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
      writeJson(d);
    } else {
      console.log(renderDiffSummary(d));
    }
    if (flags["fail-on-regression"] && (d.verdict === "regressed" || d.verdict === "mixed")) {
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "parity") {
    const authSpec = typeof flags.authoritative === "string" ? flags.authoritative : positional[0];
    const accelSpec = typeof flags.accelerator === "string" ? flags.accelerator : positional[1];
    if (!authSpec || !accelSpec) {
      throw new Error(
        "Usage: metabreak parity --authoritative <path|cmd:...> --accelerator <path|cmd:...> [--games N]"
      );
    }
    const auth = await openTarget(authSpec);
    const accel = await openTarget(accelSpec);
    try {
      const report = await runParity(auth.executor, accel.executor, {
        maxGames: Math.floor(numFlag(flags, "games", 50)),
        maxSteps: Math.floor(numFlag(flags, "max-steps", 200)),
        seedStart: Math.floor(numFlag(flags, "seed", 1)),
      });
      if (flags.json) {
        writeJson(report);
      } else {
        console.log(renderParitySummary(report));
      }
      if (!report.passed) process.exitCode = 1;
    } finally {
      await auth.executor.close();
      await accel.executor.close();
    }
    return;
  }

  if (cmd === "verify-worker") {
    const workerCmd = typeof flags.cmd === "string" ? flags.cmd : positional[0];
    if (!workerCmd) {
      throw new Error(
        "Usage: metabreak verify-worker --cmd <CMD> [--mode protocol|fixture|both] [--fixture PATH]"
      );
    }
    const modeRaw = typeof flags.mode === "string" ? flags.mode : "protocol";
    if (modeRaw !== "protocol" && modeRaw !== "fixture" && modeRaw !== "both") {
      throw new Error(`Invalid --mode "${modeRaw}" (expected "protocol" | "fixture" | "both").`);
    }
    const mode: VerifyWorkerMode = modeRaw;

    let refFixture;
    if (typeof flags.fixture === "string") {
      refFixture = (await loadAdapter(flags.fixture)).adapter;
    }
    const report = await verifyWorker(workerCmd, mode, refFixture);
    if (flags.json) {
      writeJson(report);
    } else {
      console.log(renderVerifyWorkerSummary(report));
    }
    if (!report.passed) process.exitCode = 1;
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run "metabreak --help" for usage.`);
}

main().catch((err) => {
  console.error(`metabreak error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
