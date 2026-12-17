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
import { runParity } from "./parity.js";
import { countBreaksHunted, renderBalanceCardHtml, renderBalanceCardSvg } from "./render.js";
import { replayTrace } from "./replay.js";

const ADAPTER_HYGIENE_NOTE =
  "IMPORTANT: NEVER write a duplicate toy mirror of game rules — import the real game transition function and inject RNG. For arcade/wave games, wrap the upgrade/economy loop with a scripted combat controller.";

const MCP_TOOLS = [
  {
    name: "metabreak_demo",
    description:
      "Run the bundled 1P Broken Deckbuilder demo (check + hunt + cycle replay) and write a 1200x630 Tactical Receipt SVG/HTML card. Great first smoke test.",
    inputSchema: {
      type: "object",
      properties: {
        out_dir: { type: "string", description: "Output directory (default: .metabreak-demo)" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "metabreak_check",
    description: `Run seeded invariant, determinism, and random-play telemetry checks on a 1..N sequential game adapter. ${ADAPTER_HYGIENE_NOTE}`,
    inputSchema: {
      type: "object",
      properties: {
        adapter_path: { type: "string", description: "Path to a local JS/TS adapter module" },
        cmd: { type: "string", description: "Remote Protocol v1 worker command (Python/.NET/Godot)" },
        games: { type: "integer", minimum: 1, maximum: 5000, default: 200 },
        seconds: { type: "number", minimum: 0.1, maximum: 30, default: 3 },
        max_steps: { type: "integer", minimum: 1, maximum: 2000, default: 200 },
        seed: { type: "integer", default: 1 },
        out_dir: { type: "string", default: ".metabreak" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "metabreak_hunt",
    description: `Run generational existence-proof hunting (infinite cycles, fastest win, max score, action coverage) and emit ExactTrace v2 artifacts + Tactical Receipt cards. ${ADAPTER_HYGIENE_NOTE}`,
    inputSchema: {
      type: "object",
      properties: {
        adapter_path: { type: "string", description: "Path to a local JS/TS adapter module" },
        cmd: { type: "string", description: "Remote Protocol v1 worker command (Python/.NET/Godot)" },
        games: { type: "integer", minimum: 1, maximum: 2000, default: 100 },
        seconds: { type: "number", minimum: 0.1, maximum: 30, default: 2 },
        max_steps: { type: "integer", minimum: 1, maximum: 2000, default: 120 },
        seed: { type: "integer", default: 1 },
        mode: { type: "string", enum: ["vs_random", "cooperative_bound"], default: "vs_random" },
        out_dir: { type: "string", default: ".metabreak" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "metabreak_replay",
    description:
      "Deterministically replay an ExactTrace v2 file and return a 3-state verdict (REPRODUCED | RESOLVED | INCONCLUSIVE). Fail-closed: requires explicit trusted adapter_path or cmd (never auto-executes embedded trace.adapter_path).",
    inputSchema: {
      type: "object",
      required: ["trace_path"],
      properties: {
        trace_path: { type: "string", description: "Path to saved trace.v2 JSON file" },
        adapter_path: { type: "string", description: "Trusted JS/TS adapter path (or 'builtin:demo')" },
        cmd: { type: "string", description: "Trusted remote Protocol v1 worker command" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "metabreak_diff",
    description:
      "Compare two check-report.v1.json reports (base vs head) for failure regressions, stall explosions, determinism changes, and hunt deltas.",
    inputSchema: {
      type: "object",
      required: ["base_report_path", "head_report_path"],
      properties: {
        base_report_path: { type: "string" },
        head_report_path: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "metabreak_parity",
    description:
      "Run cross-runtime differential parity between an authoritative engine and an accelerator (requires PortableAdapter: actionKey + canonicalState + randomness mode).",
    inputSchema: {
      type: "object",
      required: ["authoritative", "accelerator"],
      properties: {
        authoritative: { type: "string", description: "Adapter path or 'cmd:<worker command>'" },
        accelerator: { type: "string", description: "Adapter path or 'cmd:<worker command>'" },
        games: { type: "integer", minimum: 1, maximum: 500, default: 25 },
        max_steps: { type: "integer", minimum: 1, maximum: 2000, default: 200 },
        seed: { type: "integer", default: 1 },
      },
      additionalProperties: false,
    },
  },
];

async function openMcpTarget(spec: string): Promise<{ executor: EpisodeExecutor; label: string }> {
  if (spec === "builtin:demo") {
    return { executor: new LocalEpisodeExecutor(demoDeckbuilderAdapter), label: "builtin:demo" };
  }
  if (spec.startsWith("cmd:")) {
    const cmd = spec.slice(4).trim();
    return { executor: await RemoteWorkerExecutor.connect({ command: cmd }), label: spec };
  }
  const { adapter } = await loadAdapter(spec);
  return { executor: new LocalEpisodeExecutor(adapter), label: spec };
}

function writeArtifacts(report: CheckReport, outDir: string): void {
  fs.mkdirSync(path.join(outDir, "traces"), { recursive: true });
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
    for (const h of [report.hunt.fastest_win, report.hunt.max_score, report.hunt.cycle]) {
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
  fs.writeFileSync(path.join(outDir, "check-report.v1.json"), JSON.stringify(report, null, 2) + "\n");
  fs.writeFileSync(path.join(outDir, "balance-card.html"), renderBalanceCardHtml(report, outDir));
  fs.writeFileSync(path.join(outDir, "balance-card.svg"), renderBalanceCardSvg(report, outDir));
}

function compactReport(report: CheckReport, outDir: string) {
  return {
    game: report.game,
    players: report.players,
    summary: report.summary,
    determinism: report.determinism,
    telemetry_disclaimer: report.telemetry_disclaimer,
    seat_telemetry: report.seat_telemetry,
    top_failures: report.failures.slice(0, 5).map((f) => ({
      kind: f.kind,
      seed: f.seed,
      shrunk_steps: f.shrunk_steps,
      message: f.message,
      chain: f.decisions.slice(0, 8).map((d) => d.key),
      trace_path: path.join(outDir, f.trace_file),
    })),
    hunt: report.hunt
      ? {
          episodes_evaluated: report.hunt.episodes_evaluated,
          generations: report.hunt.generations,
          cycle: report.hunt.cycle
            ? {
                seed: report.hunt.cycle.seed,
                steps: report.hunt.cycle.steps,
                start_step: report.hunt.cycle.cycle_start_step,
                end_step: report.hunt.cycle.cycle_end_step,
                chain: report.hunt.cycle.decisions.slice(0, 8).map((d) => d.key),
                trace_path: path.join(outDir, report.hunt.cycle.trace_file),
              }
            : null,
          fastest_win: report.hunt.fastest_win
            ? {
                mode: report.hunt.fastest_win.mode,
                seed: report.hunt.fastest_win.seed,
                steps: report.hunt.fastest_win.steps,
                score: report.hunt.fastest_win.score,
                chain: report.hunt.fastest_win.decisions.slice(0, 8).map((d) => d.key),
                trace_path: path.join(outDir, report.hunt.fastest_win.trace_file),
              }
            : null,
          max_score: report.hunt.max_score
            ? {
                mode: report.hunt.max_score.mode,
                seed: report.hunt.max_score.seed,
                steps: report.hunt.max_score.steps,
                score: report.hunt.max_score.score,
                trace_path: path.join(outDir, report.hunt.max_score.trace_file),
              }
            : null,
          action_coverage: report.hunt.action_coverage,
        }
      : null,
    artifacts: {
      report_path: path.join(outDir, "check-report.v1.json"),
      card_svg_path: path.join(outDir, "balance-card.svg"),
      card_html_path: path.join(outDir, "balance-card.html"),
    },
  };
}

async function handleToolCall(name: string, args: Record<string, unknown>): Promise<unknown> {
  if (name === "metabreak_demo") {
    const outDir = typeof args.out_dir === "string" && args.out_dir ? args.out_dir : ".metabreak-demo";
    const executor = new LocalEpisodeExecutor(demoDeckbuilderAdapter);
    try {
      const report = await runCheck(executor, {
        adapterPath: "builtin:demo",
        maxGames: 200,
        maxSeconds: 2,
        maxSteps: 120,
        seedStart: 1,
      });
      report.hunt = await runHunt(executor, { maxSeconds: 1, maxSteps: 80, seedStart: 1 });
      writeArtifacts(report, outDir);
      const targetFinding = report.hunt.cycle ?? report.hunt.fastest_win;
      let replay = null;
      if (targetFinding) {
        const trace = JSON.parse(
          fs.readFileSync(path.join(outDir, targetFinding.trace_file), "utf8")
        ) as TraceArtifact;
        const r = await replayTrace(executor, trace);
        replay = {
          verdict: r.verdict,
          reproduced: r.reproduced,
          reason: r.reason,
          steps_executed: r.stepsExecuted,
        };
      }
      return { ...compactReport(report, outDir), demo_replay: replay };
    } finally {
      await executor.close();
    }
  }

  if (name === "metabreak_check" || name === "metabreak_hunt") {
    const spec =
      typeof args.cmd === "string" && args.cmd
        ? `cmd:${args.cmd}`
        : typeof args.adapter_path === "string" && args.adapter_path
        ? args.adapter_path
        : null;
    if (!spec) throw new Error(`${name} requires either 'adapter_path' or 'cmd'.`);

    const outDir = typeof args.out_dir === "string" && args.out_dir ? args.out_dir : ".metabreak";
    const games = Math.min(5000, Math.max(1, Number(args.games ?? (name === "metabreak_check" ? 200 : 100))));
    const seconds = Math.min(30, Math.max(0.1, Number(args.seconds ?? (name === "metabreak_check" ? 3 : 2))));
    const maxSteps = Math.min(2000, Math.max(1, Number(args.max_steps ?? (name === "metabreak_check" ? 200 : 120))));
    const seed = Math.floor(Number(args.seed ?? 1));

    const { executor, label } = await openMcpTarget(spec);
    try {
      const report = await runCheck(executor, {
        adapterPath: label,
        maxGames: games,
        maxSeconds: name === "metabreak_hunt" ? Math.min(1, seconds) : seconds,
        maxSteps,
        seedStart: seed,
      });
      if (name === "metabreak_hunt") {
        const mode = args.mode === "cooperative_bound" ? "cooperative_bound" : "vs_random";
        report.hunt = await runHunt(executor, {
          maxSeconds: seconds,
          maxSteps,
          seedStart: seed,
          multiplayerMode: mode,
        });
      }
      writeArtifacts(report, outDir);
      return compactReport(report, outDir);
    } finally {
      await executor.close();
    }
  }

  if (name === "metabreak_replay") {
    const tracePath = typeof args.trace_path === "string" ? args.trace_path : "";
    if (!tracePath) throw new Error("metabreak_replay requires 'trace_path'.");
    const spec =
      typeof args.cmd === "string" && args.cmd
        ? `cmd:${args.cmd}`
        : typeof args.adapter_path === "string" && args.adapter_path
        ? args.adapter_path
        : null;
    if (!spec) {
      throw new Error(
        "metabreak_replay requires explicit trusted 'adapter_path' or 'cmd' (never auto-executes trace.adapter_path)."
      );
    }
    const raw = JSON.parse(fs.readFileSync(path.resolve(tracePath), "utf8")) as TraceArtifact;
    const { executor } = await openMcpTarget(spec);
    try {
      const r = await replayTrace(executor, raw);
      return {
        verdict: r.verdict,
        reproduced: r.reproduced,
        reason: r.reason,
        steps_executed: r.stepsExecuted,
        action_chain: r.transcript.filter((t) => t.chosen_key).map((t) => t.chosen_key),
        outcome: r.outcome,
      };
    } finally {
      await executor.close();
    }
  }

  if (name === "metabreak_diff") {
    const basePath = String(args.base_report_path ?? "");
    const headPath = String(args.head_report_path ?? "");
    if (!basePath || !headPath) {
      throw new Error("metabreak_diff requires 'base_report_path' and 'head_report_path'.");
    }
    const base = JSON.parse(fs.readFileSync(path.resolve(basePath), "utf8")) as CheckReport;
    const head = JSON.parse(fs.readFileSync(path.resolve(headPath), "utf8")) as CheckReport;
    return diffReports(base, head);
  }

  if (name === "metabreak_parity") {
    const authSpec = String(args.authoritative ?? "");
    const accelSpec = String(args.accelerator ?? "");
    if (!authSpec || !accelSpec) {
      throw new Error("metabreak_parity requires 'authoritative' and 'accelerator'.");
    }
    const auth = await openMcpTarget(authSpec);
    const accel = await openMcpTarget(accelSpec);
    try {
      return await runParity(auth.executor, accel.executor, {
        maxGames: Math.min(500, Math.max(1, Number(args.games ?? 25))),
        maxSteps: Math.min(2000, Math.max(1, Number(args.max_steps ?? 200))),
        seedStart: Math.floor(Number(args.seed ?? 1)),
      });
    } finally {
      await auth.executor.close();
      await accel.executor.close();
    }
  }

  throw new Error(`Unknown tool: "${name}"`);
}

/**
 * Zero-dependency local stdio MCP server (JSON-RPC 2.0).
 * Captures raw stdout at startup and redirects process.stdout / console.log to stderr
 * during execution so game logs can never corrupt MCP stdio framing.
 */
export async function runMcpServer(): Promise<void> {
  const rawStdoutWrite = process.stdout.write.bind(process.stdout);
  let useContentLength = false;

  // Redirect any stray console.log / stdout writes from user game adapters to stderr!
  const redirectToStderr = (chunk: string | Uint8Array): boolean => {
    return process.stderr.write(chunk);
  };
  process.stdout.write = redirectToStderr as typeof process.stdout.write;
  console.log = (...items: unknown[]) => {
    process.stderr.write(items.map(String).join(" ") + "\n");
  };

  const writeResponse = (obj: unknown) => {
    const json = JSON.stringify(obj);
    if (useContentLength) {
      const byteLen = Buffer.byteLength(json, "utf8");
      rawStdoutWrite(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      rawStdoutWrite(json + "\n");
    }
  };

  let inBuf = Buffer.alloc(0);

  const processMessage = async (rawJson: string) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(rawJson) as Record<string, unknown>;
    } catch {
      writeResponse({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }

    const id = msg.id;
    const method = msg.method;
    const params = (msg.params ?? {}) as Record<string, unknown>;

    // Notifications (no id) require no response
    if (id === undefined) return;

    if (method === "initialize") {
      writeResponse({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "metabreak", version: "0.1.0" },
        },
      });
      return;
    }

    if (method === "ping") {
      writeResponse({ jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      writeResponse({ jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } });
      return;
    }

    if (method === "tools/call") {
      const toolName = String(params.name ?? "");
      const toolArgs = ((params.arguments ?? {}) as Record<string, unknown>) ?? {};
      try {
        const result = await handleToolCall(toolName, toolArgs);
        writeResponse({
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            isError: false,
          },
        });
      } catch (err) {
        writeResponse({
          jsonrpc: "2.0",
          id,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
              },
            ],
            isError: true,
          },
        });
      }
      return;
    }

    writeResponse({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${String(method)}` },
    });
  };

  let chain = Promise.resolve();

  const drainBuffer = () => {
    while (inBuf.length > 0) {
      // Check for Content-Length header framing
      const headStr = inBuf.subarray(0, Math.min(inBuf.length, 64)).toString("utf8");
      if (/^Content-Length:/i.test(headStr)) {
        useContentLength = true;
        const sep = inBuf.indexOf("\r\n\r\n");
        if (sep < 0) return;
        const headerText = inBuf.subarray(0, sep).toString("utf8");
        const m = headerText.match(/Content-Length:\s*(\d+)/i);
        if (!m) {
          inBuf = inBuf.subarray(sep + 4);
          continue;
        }
        const len = Number(m[1]);
        const total = sep + 4 + len;
        if (inBuf.length < total) return;
        const body = inBuf.subarray(sep + 4, total).toString("utf8");
        inBuf = inBuf.subarray(total);
        chain = chain.then(() => processMessage(body));
      } else {
        const nl = inBuf.indexOf(0x0a);
        if (nl < 0) return;
        const line = inBuf.subarray(0, nl).toString("utf8").trim();
        inBuf = inBuf.subarray(nl + 1);
        if (line.length > 0) {
          chain = chain.then(() => processMessage(line));
        }
      }
    }
  };

  await new Promise<void>((resolve) => {
    process.stdin.on("data", (chunk: Buffer) => {
      inBuf = Buffer.concat([inBuf, chunk]);
      drainBuffer();
    });
    process.stdin.on("end", () => {
      chain.finally(() => resolve());
    });
  });
}
