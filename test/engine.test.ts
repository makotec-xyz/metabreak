import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  type CheckReport,
  type CoreAdapter,
  GOLDEN_MULBERRY32_VECTORS,
  type PortableAdapter,
  RemoteWorkerExecutor,
  SeededRng,
  type TraceArtifact,
  canonicalJson,
  diffReports,
  mixSeed,
  replayTrace,
  resolveActionKeys,
  runCheck,
  runHunt,
  runParity,
  verifyWorker,
  wilson95,
} from "../dist/index.js";
import brokenDeckbuilder from "../examples/broken-deckbuilder.ts";
import nimSkew from "../examples/nim-skew.ts";

test("Golden Mulberry32 vectors, int(1) no-draw rule, and Math.imul mixSeed", () => {
  for (const vec of GOLDEN_MULBERRY32_VECTORS) {
    const rng = new SeededRng(vec.seed);
    assert.equal(rng.nextWord(), vec.words[0]);
    assert.equal(rng.int(1), 0); // MUST NOT advance state
    assert.equal(rng.nextWord(), vec.words[1]);
    assert.equal(rng.nextWord(), vec.words[2]);
    assert.equal(rng.nextWord(), vec.words[3]);
  }
  // Exact 32-bit Math.imul check at max uint32 (float multiply would lose low bits)
  assert.equal(mixSeed(4294967295, 0), Math.imul(4294967295, 2654435761) >>> 0);
});

test("Fail-closed canonicalJson and duplicate actionKey rejection", () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { y: true, x: null }] }), '{"a":[2,{"x":null,"y":true}],"b":1}');
  assert.equal(canonicalJson(-0), "0");
  assert.throws(() => canonicalJson(undefined));
  assert.throws(() => canonicalJson(NaN));
  assert.throws(() => canonicalJson(Infinity));
  assert.throws(() => canonicalJson(-Infinity));
  assert.throws(() => canonicalJson(new Date()));
  assert.throws(() => canonicalJson({ a: undefined }));

  // Duplicate keys fail closed
  assert.throws(() => resolveActionKeys({}, [{ a: 1, b: 2 }, { b: 2, a: 1 }]));
});

test("wilson95 enforces strictly binomial integers and computes exact bounds", () => {
  assert.throws(() => wilson95(1.5, 10));
  const perfect200 = wilson95(200, 200);
  assert.equal(perfect200.rate, 1);
  assert.ok(perfect200.low >= 0.98 && perfect200.low <= 0.985);
  assert.equal(perfect200.high, 1);
  assert.equal(perfect200.insufficient_evidence, false);

  const small = wilson95(5, 10);
  assert.equal(small.insufficient_evidence, true);
});

test("P0 #1: Reversed legal() order still replays exact semantic move; illegal key fails closed", async () => {
  const hunt = await runHunt(nimSkew, { maxSeconds: 0.4, maxEpisodes: 120, multiplayerMode: "cooperative_bound" });
  assert.ok(hunt.fastest_win, "expected nim fastest_win");

  const trace: TraceArtifact = {
    schema_version: "trace.v2",
    game: nimSkew.name,
    adapter_path: "examples/nim-skew.ts",
    kind: "fastest_win",
    mode: hunt.fastest_win.mode,
    seed: hunt.fastest_win.seed,
    decisions: hunt.fastest_win.decisions,
    message: hunt.fastest_win.message,
    steps: hunt.fastest_win.steps,
    score: hunt.fastest_win.score,
    winners: hunt.fastest_win.winners,
  };

  // Reversed legal() adapter
  const reversedNim: PortableAdapter<any, any> = {
    ...nimSkew,
    legal(state) {
      return [...nimSkew.legal(state)].reverse();
    },
  };

  const rep = await replayTrace(reversedNim, trace);
  assert.equal(rep.reproduced, true, `reversed legal() should still replay exact semantic move: ${rep.reason}`);
  assert.deepEqual(
    rep.transcript.filter((t) => t.chosen_key).map((t) => t.chosen_key),
    trace.decisions.map((d) => d.key)
  );

  // Tampered illegal key MUST fail closed
  const badTrace: TraceArtifact = {
    ...trace,
    decisions: [{ actor: 0, key: "take/9/99" }, ...trace.decisions.slice(1)],
  };
  const badRep = await replayTrace(nimSkew, badTrace);
  assert.equal(badRep.reproduced, false);
});

test("P0 #2: Identical fingerprint with changing terminal scores is caught as non_deterministic", async () => {
  let nonce = 0;
  const sneakyNonDet: CoreAdapter<{ t: number; bonus: number }, string> = {
    name: "SneakyScoreNonDet",
    players: 1,
    reset: () => ({ t: 0, bonus: ++nonce }),
    actor: (s) => (s.t >= 1 ? null : 0),
    legal: () => ["go"],
    step: (s) => {
      s.t += 1;
    },
    outcome: (s) => (s.t >= 1 ? { scores: [10 + s.bonus], winners: [0] } : null),
    fingerprint: (s) => `t=${s.t}`, // Intentionally hides bonus!
  };

  const report = await runCheck(sneakyNonDet, { adapterPath: "inline", maxGames: 5, determinismChecks: 3 });
  assert.equal(report.determinism.passed, false);
  assert.ok(report.determinism.mismatches > 0);
  assert.ok(report.failures.some((f) => f.kind === "non_deterministic"));
});

test("P0 #3: check/hunt/replay agree on maxSteps=1 win, immediate empty legal(), and empty stall trace", async () => {
  // 1. Exact maxSteps=1 win
  const oneStepWin: CoreAdapter<{ done: boolean }, string> = {
    name: "OneStepWin",
    players: 1,
    reset: () => ({ done: false }),
    actor: (s) => (s.done ? null : 0),
    legal: () => ["win"],
    step: (s) => {
      s.done = true;
    },
    outcome: (s) => (s.done ? { scores: [42], winners: [0] } : null),
    fingerprint: (s) => String(s.done),
  };
  const chk1 = await runCheck(oneStepWin, { adapterPath: "inline", maxGames: 5, maxSteps: 1 });
  assert.equal(chk1.summary.failure_count, 0);
  const hunt1 = await runHunt(oneStepWin, { maxSeconds: 0.1, maxEpisodes: 32, maxSteps: 1 });
  assert.equal(hunt1.fastest_win?.steps, 1);

  // 2. Empty legal() immediately after 1 action
  const emptyAfterOne: CoreAdapter<{ t: number }, string> = {
    name: "EmptyAfterOne",
    players: 1,
    reset: () => ({ t: 0 }),
    actor: () => 0,
    legal: (s) => (s.t === 0 ? ["go"] : []),
    step: (s) => {
      s.t += 1;
    },
    outcome: () => null,
    fingerprint: (s) => String(s.t),
  };
  const chk2 = await runCheck(emptyAfterOne, { adapterPath: "inline", maxGames: 3, maxSteps: 10 });
  const fail2 = chk2.failures.find((f) => f.kind === "empty_legal_non_terminal");
  assert.ok(fail2, "check should catch empty_legal_non_terminal");
  const rep2 = await replayTrace(emptyAfterOne, {
    schema_version: "trace.v2",
    game: emptyAfterOne.name,
    adapter_path: "inline",
    kind: fail2.kind,
    seed: fail2.seed,
    decisions: fail2.decisions,
    message: fail2.message,
    steps: fail2.shrunk_steps,
    failure_signature: fail2.signature,
  });
  assert.equal(rep2.reproduced, true, `replay must reproduce immediate empty legal: ${rep2.reason}`);

  // 3. 8-step stall with empty decisions[] MUST NOT certify stall
  const staller: CoreAdapter<{ t: number }, string> = {
    name: "Staller",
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
  const fakeStall = await replayTrace(staller, {
    schema_version: "trace.v2",
    game: "Staller",
    adapter_path: "inline",
    kind: "stall_limit",
    seed: 1,
    decisions: [],
    message: "fake empty stall",
    steps: 8,
    max_steps: 8,
  });
  assert.equal(fakeStall.reproduced, false, "0-step empty trace must NOT certify stall_limit");
});

test("P0 #4: diffReports flags 4 -> 40 stall regression as REGRESSED (never clean)", async () => {
  const staller: CoreAdapter<{ t: number }, string> = {
    name: "Staller",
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

  const base = await runCheck(staller, { adapterPath: "inline", maxGames: 4, maxSteps: 5 });
  const head = await runCheck(staller, { adapterPath: "inline", maxGames: 40, maxSteps: 5 });

  assert.equal(base.summary.failure_count, 4);
  assert.equal(head.summary.failure_count, 40);
  const diff = diffReports(base, head);
  assert.equal(diff.stall_count_delta, 36);
  assert.equal(diff.failure_count_delta, 36);
  assert.equal(diff.verdict, "regressed");
});

test("Generational hunt is deterministic and discovers 2-step win + cycle on broken-deckbuilder", async () => {
  const h1 = await runHunt(brokenDeckbuilder, { maxSeconds: 0.2, maxEpisodes: 256, maxSteps: 50, seedStart: 1 });
  const h2 = await runHunt(brokenDeckbuilder, { maxSeconds: 0.2, maxEpisodes: 256, maxSteps: 50, seedStart: 1 });

  assert.equal(h1.fastest_win?.steps, 2);
  assert.equal(h1.fastest_win?.steps, h2.fastest_win?.steps);
  assert.ok(h1.cycle, "expected infinite mana cycle");
  assert.equal(h1.cycle.cycle_end_step, h2.cycle?.cycle_end_step);
});

test("Python stdlib worker passes verify-worker (Protocol + Fixture) and JS<->Python differential parity", async () => {
  const repoRoot = path.resolve(".");
  const cleanCmd = `python3 ${path.join(repoRoot, "workers/python/metabreak_worker.py")} ${path.join(
    repoRoot,
    "workers/python/nim_fixture.py"
  )}`;
  const buggyCmd = `${cleanCmd} --attr buggy_adapter`;

  // 1. verify-worker both modes (protocol + golden Mulberry32 + 25-game JS<->Python parity)
  const vw = await verifyWorker(cleanCmd, "both", nimSkew);
  assert.equal(
    vw.passed,
    true,
    `verify-worker failed: ${JSON.stringify([...vw.protocol_checks, ...vw.fixture_checks], null, 2)}`
  );

  // 2. JS <-> Buggy Python parity catches and shrinks the injected pile-2 off-by-one bug!
  const buggyWorker = await RemoteWorkerExecutor.connect({ command: buggyCmd });
  try {
    const par = await runParity(nimSkew, buggyWorker, { maxGames: 20, maxSteps: 60, seedStart: 1 });
    assert.equal(par.passed, false, "expected parity to catch injected Python bug");
    assert.ok(par.divergences.length > 0);
    assert.ok(par.divergences[0].shrunk_steps <= par.divergences[0].original_steps);
  } finally {
    await buggyWorker.close();
  }

  // 3. Fail-closed gate: parity rejects adapter without randomness declaration
  const noRand: PortableAdapter<any, any> = { ...nimSkew, randomness: undefined };
  await assert.rejects(() => runParity(noRand, nimSkew), /randomness/);
});

test("E2E CLI: init, check, hunt, replay, diff, verify-worker, parity", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "metabreak-cli-e2e-"));
  const repoRoot = path.resolve(".");
  const cliPath = path.join(repoRoot, "dist", "cli.js");
  const pyClean = `python3 ${path.join(repoRoot, "workers/python/metabreak_worker.py")} ${path.join(
    repoRoot,
    "workers/python/nim_fixture.py"
  )}`;

  try {
    // 1. hunt + replay on broken-deckbuilder
    const deckOut = path.join(tmpDir, "out-deck");
    execFileSync(
      "node",
      [cliPath, "hunt", path.join(repoRoot, "examples/broken-deckbuilder.ts"), "--seconds", "0.5", "--out", deckOut],
      { encoding: "utf8" }
    );
    const report = JSON.parse(
      fs.readFileSync(path.join(deckOut, "check-report.v1.json"), "utf8")
    ) as CheckReport;
    assert.ok(report.hunt?.fastest_win);
    assert.ok(report.hunt?.cycle);

    const repOut = execFileSync(
      "node",
      [cliPath, "replay", path.join(deckOut, report.hunt.fastest_win.trace_file)],
      { encoding: "utf8" }
    );
    assert.match(repOut, /status: REPRODUCED/);

    // 2. CLI verify-worker both modes
    const vwOut = execFileSync(
      "node",
      [
        cliPath,
        "verify-worker",
        "--cmd",
        pyClean,
        "--mode",
        "both",
        "--fixture",
        path.join(repoRoot, "examples/nim-skew.ts"),
      ],
      { encoding: "utf8" }
    );
    assert.match(vwOut, /\[PASS\]/);

    // 3. CLI parity JS <-> Python clean
    const parOut = execFileSync(
      "node",
      [
        cliPath,
        "parity",
        "--authoritative",
        path.join(repoRoot, "examples/nim-skew.ts"),
        "--accelerator",
        `cmd:${pyClean}`,
        "--games",
        "15",
      ],
      { encoding: "utf8" }
    );
    assert.match(parOut, /\[PASS\]/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
