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
  ProtocolError,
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
  validateEpisodeResult,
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
  // Exact 32-bit avalanche mixSeed matches Python bit-for-bit and never self-cancels when seed === salt
  assert.notEqual(mixSeed(1, 1), 0);
  assert.notEqual(mixSeed(4294967295, 4294967295), 0);
  const pyMix = Number(
    execFileSync(
      "python3",
      ["-c", "import sys; sys.path.insert(0, 'workers/python'); from metabreak_worker import mix_seed; print(mix_seed(4294967295, 0))"],
      { encoding: "utf8" }
    ).trim()
  );
  assert.equal(mixSeed(4294967295, 0), pyMix);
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

    // P0.2: replay WITHOUT explicit --adapter or --cmd MUST fail closed!
    assert.throws(
      () =>
        execFileSync("node", [cliPath, "replay", path.join(deckOut, report.hunt!.fastest_win!.trace_file)], {
          encoding: "utf8",
          stdio: "pipe",
        }),
      "replay must reject missing --adapter / --cmd"
    );

    const repOut = execFileSync(
      "node",
      [
        cliPath,
        "replay",
        path.join(deckOut, report.hunt.fastest_win.trace_file),
        "--adapter",
        path.join(repoRoot, "examples/broken-deckbuilder.ts"),
      ],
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

test("Astra Audit Regressions: P0-1, P0-3, P0-4, P1-3, P1-4, P1-5, P1-11, P1-12", async () => {
  // P0-1: validateEpisodeResult rejects forged nested seed/status/missing evidence
  const req = {
    request_id: "r1",
    seed: 5,
    max_steps: 10,
    policy_mode: "random" as const,
    evidence_level: "transcript" as const,
  };
  const caps = {
    name: "Test",
    players: 2,
    has_action_key: true,
    has_canonical_state: true,
    has_cycle_key: false,
    has_action_catalog: false,
    randomness: "deterministic" as const,
    protocol_version: "1",
  };
  assert.throws(
    () =>
      validateEpisodeResult(
        { request_id: "r1", seed: 999, status: "terminal", steps: 1, outcome: { scores: [1, 0] }, winners: [0] },
        req,
        caps
      ),
    ProtocolError
  );

  // P0-3: parity catches inferred winner vs explicit winners: []
  const inferredWin: PortableAdapter<{ t: number }, string> = {
    name: "InferredWin",
    players: 1,
    randomness: "deterministic",
    reset: () => ({ t: 0 }),
    actor: (s) => (s.t >= 1 ? null : 0),
    legal: () => ["go"],
    actionKey: (_s, a) => a,
    step: (s) => { s.t += 1; },
    outcome: (s) => (s.t >= 1 ? { scores: [10] } : null),
    canonicalState: (s) => ({ t: s.t }),
    fingerprint: (s) => String(s.t),
  };
  const explicitEmptyWin: PortableAdapter<{ t: number }, string> = {
    ...inferredWin,
    name: "ExplicitEmptyWin",
    outcome: (s) => (s.t >= 1 ? { scores: [10], winners: [] } : null),
  };
  const parWin = await runParity(inferredWin, explicitEmptyWin, { maxGames: 3, maxSteps: 5 });
  assert.equal(parWin.passed, false);
  assert.equal(parWin.divergences[0]?.category, "outcome_mismatch");

  // P0-4 & P1-3: reject maxDivergences: 0, tape_driven, and invalid randomness
  await assert.rejects(() => runParity(nimSkew, nimSkew, { maxDivergences: 0 }), /maxDivergences/);
  const tapeAdapter: PortableAdapter<any, any> = { ...nimSkew, randomness: "tape_driven" };
  await assert.rejects(() => runParity(tapeAdapter, tapeAdapter), /tape_driven/);
  const badRand: PortableAdapter<any, any> = { ...nimSkew, randomness: "stochastic" as any };
  await assert.rejects(() => runParity(badRand, badRand), /supported randomness/);

  // P1-4: Cross-language canonicalJson parity (TS vs Python) on tricky floats & astral Unicode keys
  const tricky = { "\uE000": 1.0, "😀": 1e-6, big: 1e20, tiny: 1e-7, huge: 1e21 };
  const tsCanon = canonicalJson(tricky);
  const pyCanon = execFileSync(
    "python3",
    [
      "-c",
      `import sys; sys.path.insert(0, 'workers/python'); from metabreak_worker import canonical_json; print(canonical_json({'\\uE000': 1.0, '😀': 1e-6, 'big': 1e20, 'tiny': 1e-7, 'huge': 1e21}))`,
    ],
    { encoding: "utf8" }
  ).trim();
  assert.equal(tsCanon, pyCanon, `TS vs Python canonical_json diverged:\nTS: ${tsCanon}\nPY: ${pyCanon}`);

  // P1-5: Gen-0 hunt seeds must all be distinct and non-zero
  const gen0Seeds = new Set<number>();
  for (let slot = 0; slot < 16; slot++) {
    const seed = slot + 1;
    const epSeed = mixSeed(seed, mixSeed(1, slot * 7919 + 104729));
    assert.notEqual(epSeed, 0);
    gen0Seeds.add(epSeed);
  }
  assert.equal(gen0Seeds.size, 16);

  // P1-11: replayTrace rejects trace.v1 and trailing unconsumed decisions, and reproduces non_deterministic
  const v1Trace = { schema_version: "trace.v1", decisions: [] } as unknown as TraceArtifact;
  const v1Rep = await replayTrace(inferredWin, v1Trace);
  assert.equal(v1Rep.reproduced, false);

  const trailingWinTrace: TraceArtifact = {
    schema_version: "trace.v2",
    game: inferredWin.name,
    adapter_path: "inline",
    kind: "fastest_win",
    seed: 1,
    decisions: [
      { actor: 0, key: "go" },
      { actor: 0, key: "illegal_trailing" },
    ],
    message: "win with trailing decision",
    steps: 1,
    score: 10,
    winners: [0],
  };
  const trailRep = await replayTrace(inferredWin, trailingWinTrace);
  assert.equal(trailRep.reproduced, false, "trailing unconsumed decisions must fail replay");

  // P1-12: verifyWorker rejects unknown mode
  await assert.rejects(() => verifyWorker("echo hi", "bogus" as any), /Invalid verify-worker mode/);
});

test("Final 6 Astra Fixes: P0-1 winners mismatch, P1-2a null transcript, P1-7 2-cycle parity, P1-11 strict steps, P1-4 >2^53 float", async () => {
  const req = {
    request_id: "r2",
    seed: 1,
    max_steps: 10,
    policy_mode: "random" as const,
    evidence_level: "transcript" as const,
  };
  const caps = {
    name: "Test",
    players: 2,
    has_action_key: true,
    has_canonical_state: true,
    has_cycle_key: false,
    has_action_catalog: false,
    randomness: "deterministic" as const,
    protocol_version: "1",
  };

  // P0-1: contradictory winners: [1] vs outcome.winners: [0] MUST throw ProtocolError
  assert.throws(
    () =>
      validateEpisodeResult(
        {
          request_id: "r2",
          seed: 1,
          status: "terminal",
          steps: 1,
          outcome: { scores: [10, 0], winners: [0] },
          winners: [1],
          decisions: [{ actor: 0, key: "a" }],
          transcript: [{ step: 0, actor: 0, canonical_state: "s0", chosen_key: "a" }],
          initial_canonical_state: "s0",
          final_canonical_state: "s1",
        },
        req,
        caps
      ),
    ProtocolError
  );

  // P1-2a: transcript: [null] MUST throw ProtocolError
  assert.throws(
    () =>
      validateEpisodeResult(
        {
          request_id: "r2",
          seed: 1,
          status: "terminal",
          steps: 1,
          outcome: { scores: [10, 0], winners: [0] },
          winners: [0],
          decisions: [{ actor: 0, key: "a" }],
          transcript: [null],
          initial_canonical_state: "s0",
          final_canonical_state: "s1",
        },
        req,
        caps
      ),
    ProtocolError
  );

  // P1-7: 2-cycle alternating adapter on even maxGames: 4 MUST be caught!
  let toggle = 0;
  const twoCycle: CoreAdapter<{ t: number; parity: number }, string> = {
    name: "TwoCycleNonDet",
    players: 1,
    reset: () => ({ t: 0, parity: toggle++ % 2 }),
    actor: (s) => (s.t >= 1 ? null : 0),
    legal: () => ["go"],
    step: (s) => { s.t += 1; },
    outcome: (s) => (s.t >= 1 ? { scores: [10], winners: s.parity === 0 ? [0] : [] } : null),
    fingerprint: (s) => `t=${s.t}`,
  };
  const chkTwo = await runCheck(twoCycle, { adapterPath: "inline", maxGames: 4, determinismChecks: 4 });
  assert.equal(chkTwo.determinism.passed, false, "2-cycle alternating adapter on even batch must fail determinism");
  assert.ok(chkTwo.determinism.mismatches > 0);

  // P1-11: cycle declaring wrong steps: 77 MUST fail replay
  const cycRep = await replayTrace(brokenDeckbuilder, {
    schema_version: "trace.v2",
    game: brokenDeckbuilder.name,
    adapter_path: "examples/broken-deckbuilder.ts",
    kind: "cycle",
    seed: 1,
    decisions: [
      { actor: 0, key: "spark_ritual" },
      { actor: 0, key: "echo_crystal" },
    ],
    message: "stale steps",
    steps: 77,
    cycle_start_step: 0,
    cycle_end_step: 2,
  });
  assert.equal(cycRep.reproduced, false, "cycle with wrong steps=77 must fail replay");

  // P1-4: >2^53 float 1.0000000000000001e18 matches between TS and Python!
  const bigFloatTs = canonicalJson(1.0000000000000001e18);
  const bigFloatPy = execFileSync(
    "python3",
    [
      "-c",
      "import sys; sys.path.insert(0, 'workers/python'); from metabreak_worker import canonical_json; print(canonical_json(1.0000000000000001e18))",
    ],
    { encoding: "utf8" }
  ).trim();
  assert.equal(bigFloatTs, bigFloatPy, `>2^53 float mismatch: TS=${bigFloatTs} vs PY=${bigFloatPy}`);
});

test("Pure-C# .NET worker passes verify-worker (Protocol + Fixture) and JS<->C# differential parity", async () => {
  const repoRoot = path.resolve(".");
  const csproj = path.join(repoRoot, "workers/dotnet/MetabreakWorker.csproj");
  const builtDll = path.join(repoRoot, "workers/dotnet/bin/Release/net8.0/MetabreakWorker.dll");

  // Resolve dotnet SDK (system dotnet if SDK available, else mise dotnet@8)
  let dotnetPrefix = "dotnet";
  try {
    const sdks = execFileSync("dotnet", ["--list-sdks"], { encoding: "utf8" }).trim();
    if (!sdks) dotnetPrefix = "mise exec dotnet@8 -- dotnet";
  } catch {
    dotnetPrefix = "mise exec dotnet@8 -- dotnet";
  }

  if (!fs.existsSync(builtDll)) {
    execFileSync("bash", ["-lc", `${dotnetPrefix} build "${csproj}" -c Release`], { encoding: "utf8" });
  }

  const cleanCmd = `${dotnetPrefix} "${builtDll}"`;
  const buggyCmd = `${dotnetPrefix} "${builtDll}" --buggy`;

  // 1. verify-worker both modes (protocol + Golden Mulberry32 + 25-game JS<->C# bit-exact parity)
  const vw = await verifyWorker(cleanCmd, "both", nimSkew);
  assert.equal(
    vw.passed,
    true,
    `.NET verify-worker failed: ${JSON.stringify([...vw.protocol_checks, ...vw.fixture_checks], null, 2)}`
  );

  // 2. JS <-> Buggy C# parity catches and shrinks the injected pile-2 off-by-one bug!
  const buggyWorker = await RemoteWorkerExecutor.connect({ command: buggyCmd });
  try {
    const par = await runParity(nimSkew, buggyWorker, { maxGames: 20, maxSteps: 60, seedStart: 1 });
    assert.equal(par.passed, false, "expected parity to catch injected C# bug");
    assert.ok(par.divergences.length > 0);
    assert.ok(par.divergences[0].shrunk_steps <= par.divergences[0].original_steps);
  } finally {
    await buggyWorker.close();
  }
});

test("P0.1 Package Hygiene: npm pack --dry-run contains zero binaries, zero __pycache__, and zero /home/ strings", () => {
  const repoRoot = path.resolve(".");
  const raw = execFileSync("npm", ["pack", "--dry-run", "--json"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const parsed = JSON.parse(raw) as Array<{ files: Array<{ path: string; size: number }> }>;
  assert.ok(Array.isArray(parsed) && parsed.length === 1);
  const files = parsed[0].files;
  assert.ok(files.length > 0, "expected packed files list");

  for (const f of files) {
    const p = f.path;
    assert.ok(!/\.(dll|pdb|exe|so|dylib|pyc)$/i.test(p), `binary/bytecode leaked into tarball: ${p}`);
    assert.ok(!/(^|\/)(bin|obj|__pycache__)\//i.test(p), `build dir leaked into tarball: ${p}`);
    const content = fs.readFileSync(path.join(repoRoot, p), "utf8");
    assert.ok(!content.includes("/home/"), `local /home/ path leaked in packed file: ${p}`);
  }
});

test("Kino Polish: `metabreak demo` works from any cwd and emits 1200x630 Direction B Tactical Receipt", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "metabreak-demo-e2e-"));
  const cliPath = path.resolve("dist", "cli.js");
  const outDir = path.join(tmpDir, "demo-out");
  try {
    // Run from os.tmpdir() (zero repo checkout required!)
    const out = execFileSync("node", [cliPath, "demo", "--out", outDir], {
      cwd: tmpDir,
      encoding: "utf8",
    });
    assert.match(out, /\[cycle\]/);
    assert.match(out, /\[fastest_win:solo\]/);
    assert.match(out, /status: REPRODUCED/);

    const svg = fs.readFileSync(path.join(outDir, "balance-card.svg"), "utf8");
    assert.match(svg, /width="1200" height="630"/);
    assert.match(svg, /#0b0e13/);
    assert.match(svg, /#f26457/);
    assert.match(svg, /BREAKS FOUND/);
    assert.match(svg, /Infinite cycle in 2 steps/);
    assert.match(svg, /metabreak\.dev · npx github:makotec-xyz\/metabreak demo/);

    const html = fs.readFileSync(path.join(outDir, "balance-card.html"), "utf8");
    assert.match(html, /#0b0e13/);
    assert.match(html, /studios#waitlist/);
    assert.match(html, /500 KiB/);
    assert.ok(!html.includes("insufficient_evidence"), "1P card must not show raw insufficient_evidence enum noise");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Strict --json on check & hunt + 3-state replay verdicts (REPRODUCED / RESOLVED / INCONCLUSIVE)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "metabreak-json-verdict-"));
  const cliPath = path.resolve("dist", "cli.js");
  try {
    // 1. Strict --json on check (must parse as pure JSON with zero banner noise)
    const checkStdout = execFileSync(
      "node",
      [cliPath, "check", path.resolve("examples/nim-skew.ts"), "--games", "20", "--out", path.join(tmpDir, "chk"), "--json"],
      { encoding: "utf8" }
    );
    const checkJson = JSON.parse(checkStdout) as CheckReport;
    assert.equal(checkJson.schema_version, "check-report.v1");
    assert.equal(checkJson.summary.games_completed, 20);

    // 2. Strict --json on hunt
    const huntStdout = execFileSync(
      "node",
      [cliPath, "hunt", path.resolve("examples/broken-deckbuilder.ts"), "--games", "20", "--seconds", "0.5", "--out", path.join(tmpDir, "hnt"), "--json"],
      { encoding: "utf8" }
    );
    const huntJson = JSON.parse(huntStdout) as CheckReport;
    assert.equal(huntJson.schema_version, "check-report.v1");
    assert.ok(huntJson.hunt?.cycle, "expected cycle in hunt --json");

    // 3. 3-state replay verdicts: REPRODUCED, RESOLVED, INCONCLUSIVE
    const cycleTrace: TraceArtifact = {
      schema_version: "trace.v2",
      game: brokenDeckbuilder.name,
      adapter_path: "examples/broken-deckbuilder.ts",
      kind: "cycle",
      seed: 1,
      decisions: [
        { actor: 0, key: "spark_ritual" },
        { actor: 0, key: "echo_crystal" },
      ],
      message: "cycle",
      steps: 2,
      cycle_start_step: 0,
      cycle_end_step: 2,
    };

    const repRepro = await replayTrace(brokenDeckbuilder, cycleTrace);
    assert.equal(repRepro.verdict, "REPRODUCED");
    assert.equal(repRepro.reproduced, true);

    // Patched adapter: echo_crystal now deals 1 dmg to boss, breaking the cycle -> RESOLVED!
    const patchedDeck: PortableAdapter<any, any> = {
      ...brokenDeckbuilder,
      step(state, action) {
        brokenDeckbuilder.step(state, action);
        if (action === "echo_crystal") state.bossHp -= 1;
      },
    };
    const repResolved = await replayTrace(patchedDeck, cycleTrace);
    assert.equal(repResolved.verdict, "RESOLVED");
    assert.equal(repResolved.reproduced, false);

    // Broken/renamed key -> INCONCLUSIVE (must NEVER be RESOLVED!)
    const badKeyTrace: TraceArtifact = {
      ...cycleTrace,
      decisions: [
        { actor: 0, key: "spark_ritual" },
        { actor: 0, key: "nonexistent_card" },
      ],
    };
    const repInconc = await replayTrace(brokenDeckbuilder, badKeyTrace);
    assert.equal(repInconc.verdict, "INCONCLUSIVE");
    assert.equal(repInconc.reproduced, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Live stdio MCP server (`node dist/cli.js mcp`): initialize -> tools/list -> tools/call metabreak_demo", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "metabreak-mcp-e2e-"));
  const cliPath = path.resolve("dist", "cli.js");
  const outDir = path.join(tmpDir, "mcp-demo");

  try {
    const requests = [
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "metabreak_demo", arguments: { out_dir: outDir } },
      }),
    ].join("\n") + "\n";

    const stdout = execFileSync("node", [cliPath, "mcp"], {
      input: requests,
      encoding: "utf8",
      cwd: tmpDir,
    });

    const lines = stdout
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    assert.equal(lines.length, 3, `expected 3 clean JSON-RPC responses, got ${lines.length}`);

    const rInit = JSON.parse(lines[0]) as { id: number; result: { serverInfo: { name: string } } };
    assert.equal(rInit.id, 1);
    assert.equal(rInit.result.serverInfo.name, "metabreak");

    const rList = JSON.parse(lines[1]) as { id: number; result: { tools: Array<{ name: string }> } };
    assert.equal(rList.id, 2);
    const toolNames = rList.result.tools.map((t) => t.name).sort();
    assert.deepEqual(toolNames, [
      "metabreak_check",
      "metabreak_demo",
      "metabreak_diff",
      "metabreak_hunt",
      "metabreak_parity",
      "metabreak_replay",
    ]);

    const rDemo = JSON.parse(lines[2]) as {
      id: number;
      result: { isError: boolean; content: Array<{ text: string }> };
    };
    assert.equal(rDemo.id, 3);
    assert.equal(rDemo.result.isError, false);
    const demoPayload = JSON.parse(rDemo.result.content[0].text) as {
      hunt: { cycle: unknown; fastest_win: unknown };
      demo_replay: { verdict: string; reproduced: boolean };
    };
    assert.ok(demoPayload.hunt.cycle);
    assert.ok(demoPayload.hunt.fastest_win);
    assert.equal(demoPayload.demo_replay.verdict, "REPRODUCED");
    assert.equal(demoPayload.demo_replay.reproduced, true);
    assert.ok(fs.existsSync(path.join(outDir, "balance-card.svg")));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Dogfooding polish: --json stdout isolation, RealDate generated_at, max_score drift -> INCONCLUSIVE, hunt_seconds", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "metabreak-dogfood-fixes-"));
  const cliPath = path.resolve("dist", "cli.js");
  const noisyAdapterPath = path.join(tmpDir, "noisy-frozen-clock.mjs");

  // Adapter that (1) overrides globalThis.Date to year 2000, (2) spams console.log & process.stdout.write,
  // and (3) omits actionCatalog() to trigger the 1-line hint on non-JSON output.
  const adapterCode = `
const OrigDate = globalThis.Date;
const FIXED_MS = OrigDate.UTC(2000, 0, 1, 0, 0, 0);
globalThis.Date = class FrozenDate extends OrigDate {
  constructor(...args) {
    super(...(args.length === 0 ? [FIXED_MS] : args));
  }
  static now() { return FIXED_MS; }
};

export default {
  name: "NoisyFrozenClock",
  players: 1,
  reset(seed) {
    console.log("NOISY_CONSOLE_LOG seed=" + seed);
    process.stdout.write("NOISY_STDOUT_WRITE\\n");
    return { t: 0, score: 0 };
  },
  actor(s) { return s.t >= 2 ? null : 0; },
  legal() { return ["inc", "boost"]; },
  step(s, a) {
    console.log("STEP_NOISE " + a);
    s.t += 1;
    s.score += a === "boost" ? 10 : 1;
  },
  outcome(s) {
    return s.t >= 2 ? { scores: [s.score], winners: [0] } : null;
  },
  fingerprint(s) { return s.t + ":" + s.score; },
};
`;

  try {
    fs.writeFileSync(noisyAdapterPath, adapterCode, "utf8");

    // 1 & 2. check --json: stdout must be pure JSON despite console.log + process.stdout.write,
    // and generated_at must reflect real wall-clock year (>= 2026), NOT frozen year 2000.
    const checkStdout = execFileSync(
      "node",
      [cliPath, "check", noisyAdapterPath, "--games", "5", "--out", path.join(tmpDir, "chk"), "--json"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
    const checkJson = JSON.parse(checkStdout) as CheckReport;
    assert.equal(checkJson.schema_version, "check-report.v1");
    assert.equal(checkJson.game, "NoisyFrozenClock");
    const checkYear = new Date(checkJson.generated_at).getUTCFullYear();
    assert.ok(checkYear >= 2026, `expected real generated_at year >= 2026, got ${checkJson.generated_at}`);

    // 1 & 4. hunt --json: stdout is pure JSON, generated_at is real, and budget.hunt_seconds is recorded.
    const huntStdout = execFileSync(
      "node",
      [cliPath, "hunt", noisyAdapterPath, "--games", "5", "--seconds", "0.4", "--out", path.join(tmpDir, "hnt"), "--json"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
    const huntJson = JSON.parse(huntStdout) as CheckReport;
    assert.equal(huntJson.budget.hunt_seconds, 0.4);
    assert.ok(new Date(huntJson.generated_at).getUTCFullYear() >= 2026);

    // 4b. Non-JSON hunt output prints the 1-line actionCatalog() hint when actionCatalog is omitted.
    const huntText = execFileSync(
      "node",
      [cliPath, "hunt", noisyAdapterPath, "--games", "5", "--seconds", "0.2", "--out", path.join(tmpDir, "hnt2")],
      { encoding: "utf8" }
    );
    assert.match(huntText, /actionCatalog\(\)/);

    // 3. replayTrace on max_score trace with score drift (same terminal outcome class, different score)
    // MUST return INCONCLUSIVE, never RESOLVED.
    const driftedScoreAdapter: CoreAdapter<{ t: number }, string> = {
      name: "DriftedScoreGame",
      players: 1,
      reset: () => ({ t: 0 }),
      actor: (s) => (s.t >= 2 ? null : 0),
      legal: () => ["play"],
      actionKey: (_s, a) => a,
      step: (s) => { s.t += 1; },
      outcome: (s) => (s.t >= 2 ? { scores: [8136], winners: [0] } : null),
      fingerprint: (s) => `t=${s.t}`,
    };

    const maxScoreTrace: TraceArtifact = {
      schema_version: "trace.v2",
      game: "DriftedScoreGame",
      adapter_path: "inline",
      kind: "max_score",
      seed: 1,
      decisions: [
        { actor: 0, key: "play" },
        { actor: 0, key: "play" },
      ],
      message: "max score 8178",
      steps: 2,
      score: 8178,
      winners: [0],
    };

    const repDrift = await replayTrace(driftedScoreAdapter, maxScoreTrace);
    assert.equal(repDrift.reproduced, false);
    assert.equal(repDrift.verdict, "INCONCLUSIVE", `expected INCONCLUSIVE on score drift, got ${repDrift.verdict}`);
    assert.match(repDrift.reason, /Score drift/i);

    // Order-insensitive tied winners [0,1] vs [1,0] with drifted score MUST also be INCONCLUSIVE (not RESOLVED).
    const tiedOrderAdapter: CoreAdapter<{ t: number }, string> = {
      ...driftedScoreAdapter,
      players: 2,
      outcome: (s) => (s.t >= 2 ? { scores: [4, 4], winners: [1, 0] } : null),
    };
    const repTiedDrift = await replayTrace(tiedOrderAdapter, {
      ...maxScoreTrace,
      score: 5,
      winners: [0, 1],
    });
    assert.equal(repTiedDrift.reproduced, false);
    assert.equal(repTiedDrift.verdict, "INCONCLUSIVE");

    // Whereas if the patched adapter no longer wins (outcome class changed: winners: []), it IS RESOLVED.
    const fixedScoreAdapter: CoreAdapter<{ t: number }, string> = {
      ...driftedScoreAdapter,
      outcome: (s) => (s.t >= 2 ? { scores: [8136], winners: [] } : null),
    };
    const repFixed = await replayTrace(fixedScoreAdapter, maxScoreTrace);
    assert.equal(repFixed.reproduced, false);
    assert.equal(repFixed.verdict, "RESOLVED");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
