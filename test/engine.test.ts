import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  type CheckReport,
  type MetabreakAdapter,
  type TraceArtifact,
  diffReports,
  replayTrace,
  runCheck,
  runHunt,
  wilson95,
} from "../dist/index.js";
import brokenDeckbuilder from "../examples/broken-deckbuilder.ts";
import nimSkew from "../examples/nim-skew.ts";

test("wilson95 computes exact bounds and insufficient_evidence flag", () => {
  const zero = wilson95(0, 0);
  assert.equal(zero.insufficient_evidence, true);
  assert.equal(zero.low, 0);
  assert.equal(zero.high, 1);

  const perfect200 = wilson95(200, 200);
  assert.equal(perfect200.rate, 1);
  assert.ok(perfect200.low >= 0.98 && perfect200.low <= 0.985, `expected ~0.9812, got ${perfect200.low}`);
  assert.equal(perfect200.high, 1);
  assert.equal(perfect200.insufficient_evidence, false);

  const small = wilson95(5, 10);
  assert.equal(small.insufficient_evidence, true);

  const powered = wilson95(100, 200);
  assert.equal(powered.rate, 0.5);
  assert.equal(powered.insufficient_evidence, false);
});

test("runCheck passes cleanly on 2P functional Nim adapter", () => {
  const report = runCheck(nimSkew, {
    adapterPath: "examples/nim-skew.ts",
    maxGames: 80,
    maxSeconds: 2,
    maxSteps: 100,
    seedStart: 1,
  });

  assert.equal(report.schema_version, "check-report.v1");
  assert.equal(report.players, 2);
  assert.equal(report.summary.games_completed, 80);
  assert.equal(report.summary.failure_count, 0);
  assert.equal(report.determinism.passed, true);
  assert.equal(report.determinism.checked_games, 10);
  assert.equal(
    report.telemetry_disclaimer,
    "random-play telemetry — not a strategic balance verdict"
  );
  assert.equal(report.seat_telemetry.length, 2);
  const sumRates = report.seat_telemetry[0].win_rate + report.seat_telemetry[1].win_rate;
  assert.ok(Math.abs(sumRates - 1.0) < 0.01, `expected seat win rates to sum to 1, got ${sumRates}`);
});

test("runCheck catches exception, shrinks trace, and replays deterministically on broken-deckbuilder", () => {
  const report = runCheck(brokenDeckbuilder, {
    adapterPath: "examples/broken-deckbuilder.ts",
    maxGames: 400,
    maxSeconds: 3,
    maxSteps: 120,
    seedStart: 1,
  });

  const crash = report.failures.find((f) => f.kind === "exception");
  assert.ok(crash, "expected check to catch unstable_transmute exception");
  assert.ok(crash.shrunk_steps <= crash.original_steps);

  const trace: TraceArtifact = {
    schema_version: "trace.v1",
    game: report.game,
    adapter_path: report.adapter_path,
    kind: crash.kind,
    seed: crash.seed,
    actions: crash.actions,
    message: crash.message,
    steps: crash.shrunk_steps,
  };
  const rep = replayTrace(brokenDeckbuilder, trace);
  assert.equal(rep.reproduced, true, `expected crash trace to reproduce: ${rep.reason}`);
});

test("runCheck catches synthetic invariants: empty_legal, invalid_actor, invalid_outcome, non_deterministic, stall_limit", () => {
  const emptyLegalAdapter: MetabreakAdapter<{ t: number }, string> = {
    name: "EmptyLegal",
    players: 1,
    reset: () => ({ t: 0 }),
    actor: () => 0,
    legal: () => [],
    step: () => {},
    outcome: () => null,
    fingerprint: (s) => String(s.t),
  };
  const r1 = runCheck(emptyLegalAdapter, { adapterPath: "inline", maxGames: 5 });
  assert.equal(r1.failures[0]?.kind, "empty_legal_non_terminal");

  const badActorAdapter: MetabreakAdapter<{ t: number }, string> = {
    name: "BadActor",
    players: 2,
    reset: () => ({ t: 0 }),
    actor: () => 5,
    legal: () => ["a"],
    step: () => {},
    outcome: () => null,
    fingerprint: (s) => String(s.t),
  };
  const r2 = runCheck(badActorAdapter, { adapterPath: "inline", maxGames: 5 });
  assert.equal(r2.failures[0]?.kind, "invalid_actor");

  const badOutcomeAdapter: MetabreakAdapter<{ t: number }, string> = {
    name: "BadOutcome",
    players: 2,
    reset: () => ({ t: 0 }),
    actor: () => null,
    legal: () => [],
    step: () => {},
    outcome: () => ({ scores: [1] }), // wrong length
    fingerprint: (s) => String(s.t),
  };
  const r3 = runCheck(badOutcomeAdapter, { adapterPath: "inline", maxGames: 5 });
  assert.equal(r3.failures[0]?.kind, "invalid_outcome");

  let callCount = 0;
  const nonDetAdapter: MetabreakAdapter<{ t: number; nonce: number }, string> = {
    name: "NonDet",
    players: 1,
    reset: () => ({ t: 0, nonce: ++callCount }),
    actor: (s) => (s.t >= 2 ? null : 0),
    legal: () => ["a"],
    step: (s) => {
      s.t += 1;
    },
    outcome: (s) => (s.t >= 2 ? { scores: [1], winners: [0] } : null),
    fingerprint: (s) => `${s.t}:${s.nonce}`,
  };
  const r4 = runCheck(nonDetAdapter, { adapterPath: "inline", maxGames: 3 });
  assert.equal(r4.determinism.passed, false);
  assert.equal(r4.failures.some((f) => f.kind === "non_deterministic"), true);

  const stallAdapter: MetabreakAdapter<{ t: number }, string> = {
    name: "Stall",
    players: 1,
    reset: () => ({ t: 0 }),
    actor: () => 0,
    legal: () => ["wait"],
    step: (s) => {
      s.t += 1;
    },
    outcome: () => null,
    fingerprint: (s) => String(s.t),
  };
  const r5 = runCheck(stallAdapter, { adapterPath: "inline", maxGames: 3, maxSteps: 15 });
  assert.equal(r5.summary.stall_count, 3);
  assert.equal(r5.failures[0]?.kind, "stall_limit");
});

test("runHunt discovers 2-step fastest_win, infinite cycle, and max_score on broken-deckbuilder", () => {
  const hunt = runHunt(brokenDeckbuilder, {
    maxSeconds: 1.5,
    maxSteps: 60,
    seedStart: 1,
  });

  assert.ok(hunt.fastest_win, "expected fastest_win to be discovered");
  assert.equal(hunt.fastest_win.mode, "solo");
  assert.equal(hunt.fastest_win.steps, 2, `expected 2-step Turn-1 exploit win, got ${hunt.fastest_win.steps}`);

  assert.ok(hunt.cycle, "expected infinite-mana cycle to be discovered");
  assert.ok(
    (hunt.cycle.cycle_end_step ?? 0) > (hunt.cycle.cycle_start_step ?? 0),
    "expected valid cycle step bounds"
  );

  assert.ok(hunt.max_score, "expected max_score to be discovered");

  // Verify exact deterministic replay of both fastest_win and cycle
  const winTrace: TraceArtifact = {
    schema_version: "trace.v1",
    game: brokenDeckbuilder.name,
    adapter_path: "examples/broken-deckbuilder.ts",
    kind: "fastest_win",
    mode: hunt.fastest_win.mode,
    seed: hunt.fastest_win.seed,
    actions: hunt.fastest_win.actions,
    message: hunt.fastest_win.message,
    steps: hunt.fastest_win.steps,
    score: hunt.fastest_win.score,
    winners: hunt.fastest_win.winners,
  };
  const winRep = replayTrace(brokenDeckbuilder, winTrace);
  assert.equal(winRep.reproduced, true, `fastest_win replay failed: ${winRep.reason}`);

  const cycleTrace: TraceArtifact = {
    schema_version: "trace.v1",
    game: brokenDeckbuilder.name,
    adapter_path: "examples/broken-deckbuilder.ts",
    kind: "cycle",
    mode: hunt.cycle.mode,
    seed: hunt.cycle.seed,
    actions: hunt.cycle.actions,
    message: hunt.cycle.message,
    steps: hunt.cycle.steps,
    cycle_fingerprint: hunt.cycle.cycle_fingerprint,
    cycle_start_step: hunt.cycle.cycle_start_step,
    cycle_end_step: hunt.cycle.cycle_end_step,
  };
  const cycleRep = replayTrace(brokenDeckbuilder, cycleTrace);
  assert.equal(cycleRep.reproduced, true, `cycle replay failed: ${cycleRep.reason}`);
});

test("runHunt respects 2P mode labels (vs_random and cooperative_bound)", () => {
  const vsRand = runHunt(nimSkew, { maxSeconds: 0.5, multiplayerMode: "vs_random" });
  assert.equal(vsRand.fastest_win?.mode, "vs_random");

  const coop = runHunt(nimSkew, { maxSeconds: 0.5, multiplayerMode: "cooperative_bound" });
  assert.equal(coop.fastest_win?.mode, "cooperative_bound");
  assert.ok((coop.fastest_win?.steps ?? 99) <= 3, "cooperative 3-pile Nim win takes 3 moves");
});

test("diffReports detects regressions and improvements", () => {
  const clean = runCheck(nimSkew, { adapterPath: "examples/nim-skew.ts", maxGames: 30 });
  const broken = runCheck(brokenDeckbuilder, { adapterPath: "examples/broken-deckbuilder.ts", maxGames: 200 });

  const reg = diffReports(clean, broken);
  assert.equal(reg.verdict, "regressed");
  assert.ok(reg.new_failure_kinds.includes("exception"));

  const imp = diffReports(broken, clean);
  assert.equal(imp.verdict, "improved");
  assert.ok(imp.fixed_failure_kinds.includes("exception"));
});

test("E2E CLI: init, check, hunt, replay, diff emit valid JSON, HTML, and SVG cards", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "metabreak-cli-test-"));
  const repoRoot = path.resolve(".");
  const cliPath = path.join(repoRoot, "dist", "cli.js");

  try {
    // 1. init
    const initFile = path.join(tmpDir, "starter.adapter.ts");
    execFileSync("node", [cliPath, "init", initFile], { encoding: "utf8" });
    assert.ok(fs.existsSync(initFile));

    // 2. check on nim-skew
    const nimOut = path.join(tmpDir, "out-nim");
    const nimStdout = execFileSync(
      "node",
      [cliPath, "check", path.join(repoRoot, "examples", "nim-skew.ts"), "--games", "40", "--out", nimOut],
      { encoding: "utf8" }
    );
    assert.match(nimStdout, /determinism: PASS/);
    assert.ok(fs.existsSync(path.join(nimOut, "check-report.v1.json")));
    assert.ok(fs.existsSync(path.join(nimOut, "balance-card.html")));
    assert.ok(fs.existsSync(path.join(nimOut, "balance-card.svg")));

    // 3. hunt on broken-deckbuilder
    const deckOut = path.join(tmpDir, "out-deck");
    const deckStdout = execFileSync(
      "node",
      [
        cliPath,
        "hunt",
        path.join(repoRoot, "examples", "broken-deckbuilder.ts"),
        "--seconds",
        "1",
        "--out",
        deckOut,
      ],
      { encoding: "utf8" }
    );
    assert.match(deckStdout, /\[cycle\]/);
    assert.match(deckStdout, /\[fastest_win:solo\]/);

    const report = JSON.parse(
      fs.readFileSync(path.join(deckOut, "check-report.v1.json"), "utf8")
    ) as CheckReport;
    assert.equal(report.schema_version, "check-report.v1");
    assert.ok(report.hunt?.cycle, "CLI hunt report should include cycle");
    assert.ok(report.hunt?.fastest_win, "CLI hunt report should include fastest_win");

    const html = fs.readFileSync(path.join(deckOut, "balance-card.html"), "utf8");
    assert.match(html, /#0c0e0c/);
    assert.match(html, /#b8cc52/);
    assert.match(html, /bot-waitlist/);
    assert.match(html, /random-play telemetry — not a strategic balance verdict/);

    const svg = fs.readFileSync(path.join(deckOut, "balance-card.svg"), "utf8");
    assert.match(svg, /^<svg /);
    assert.match(svg, /BREAKS FOUND/);

    // 4. replay hunted cycle trace
    const cycleTracePath = path.join(deckOut, report.hunt.cycle.trace_file);
    const replayStdout = execFileSync("node", [cliPath, "replay", cycleTracePath], {
      encoding: "utf8",
    });
    assert.match(replayStdout, /status: REPRODUCED/);

    // 5. diff nim (clean) vs deck (broken)
    const diffStdout = execFileSync(
      "node",
      [
        cliPath,
        "diff",
        path.join(nimOut, "check-report.v1.json"),
        path.join(deckOut, "check-report.v1.json"),
      ],
      { encoding: "utf8" }
    );
    assert.match(diffStdout, /verdict: REGRESSED/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
