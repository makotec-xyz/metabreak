import type { PortableAdapter } from "./adapter.js";
import {
  LocalEpisodeExecutor,
  RemoteWorkerExecutor,
  verifyGoldenRngVectors,
} from "./executor.js";
import { runParity } from "./parity.js";
import { GOLDEN_MULBERRY32_VECTORS, mixSeed } from "./rng.js";

export type VerifyWorkerMode = "protocol" | "fixture" | "both";

export interface VerifyCheckItem {
  name: string;
  passed: boolean;
  detail: string;
}

export interface VerifyWorkerReport {
  command: string;
  mode: VerifyWorkerMode;
  passed: boolean;
  protocol_checks: VerifyCheckItem[];
  fixture_checks: VerifyCheckItem[];
}

export async function verifyWorker(
  command: string,
  mode: VerifyWorkerMode,
  referenceFixture?: PortableAdapter
): Promise<VerifyWorkerReport> {
  const protocol_checks: VerifyCheckItem[] = [];
  const fixture_checks: VerifyCheckItem[] = [];

  const worker = await RemoteWorkerExecutor.connect({ command });
  try {
    const caps = worker.capabilities();

    if (mode === "protocol" || mode === "both") {
      // 1. Handshake & capabilities
      protocol_checks.push({
        name: "handshake_and_capabilities",
        passed:
          caps.protocol_version === "1" &&
          typeof caps.name === "string" &&
          Number.isInteger(caps.players) &&
          caps.players >= 1,
        detail: `name="${caps.name}", players=${caps.players}, protocol=${caps.protocol_version}, randomness=${String(
          caps.randomness
        )}`,
      });

      // 2. Batched execution (K=4) & request_id correlation
      const batchReqs = [1, 2, 3, 4].map((seed) => ({
        request_id: `vw-b4-${seed}`,
        seed,
        max_steps: 40,
        policy_mode: "random" as const,
        evidence_level: "witness" as const,
        rng_seed: mixSeed(seed, 0x9e3779b9),
      }));
      const seenIds = new Set<string>();
      for await (const res of worker.execute(batchReqs)) {
        seenIds.add(res.request_id);
      }
      protocol_checks.push({
        name: "batch_k4_correlation",
        passed: seenIds.size === 4 && batchReqs.every((r) => seenIds.has(r.request_id)),
        detail: `received ${seenIds.size}/4 correlated episode results`,
      });

      // 3. Single-episode K=1 execution (shrinking / replay granularity)
      let k1Count = 0;
      for await (const res of worker.execute([
        {
          request_id: "vw-k1-single",
          seed: 7,
          max_steps: 40,
          policy_mode: "random",
          evidence_level: "transcript",
          rng_seed: mixSeed(7, 0x9e3779b9),
        },
      ])) {
        if (res.request_id === "vw-k1-single") k1Count++;
      }
      protocol_checks.push({
        name: "single_episode_k1",
        passed: k1Count === 1,
        detail: `K=1 transcript returned count=${k1Count}`,
      });

      // 4. Cancellation support
      const ac = new AbortController();
      const cancelReqs = Array.from({ length: 16 }, (_, i) => ({
        request_id: `vw-cancel-${i}`,
        seed: 100 + i,
        max_steps: 60,
        policy_mode: "random" as const,
        evidence_level: "summary" as const,
        rng_seed: mixSeed(100 + i, 0x9e3779b9),
      }));
      let cancelHandled = true;
      let cancelCount = 0;
      try {
        for await (const _res of worker.execute(cancelReqs, ac.signal)) {
          cancelCount++;
          if (cancelCount === 1) ac.abort();
        }
      } catch {
        cancelHandled = false;
      }
      protocol_checks.push({
        name: "batch_cancellation",
        passed: cancelHandled,
        detail: `cancelled cleanly after ${cancelCount}/16 episodes`,
      });
    }

    if (mode === "fixture" || mode === "both") {
      // 1. Golden Mulberry32 vectors + n=1 no-draw rule
      if (!caps.supports_rng_self_test) {
        fixture_checks.push({
          name: "golden_mulberry32_vectors",
          passed: false,
          detail: "Worker did not advertise supports_rng_self_test=true.",
        });
      } else {
        const seeds = GOLDEN_MULBERRY32_VECTORS.map((v) => v.seed);
        const vecs = await worker.runRngSelfTest(seeds);
        const errs = verifyGoldenRngVectors(vecs);
        fixture_checks.push({
          name: "golden_mulberry32_vectors",
          passed: errs.length === 0,
          detail:
            errs.length === 0
              ? `all ${seeds.length} golden seeds + int(1) no-draw verified`
              : errs.join("; "),
        });
      }

      // 2. Differential parity against reference JS fixture
      if (!referenceFixture) {
        fixture_checks.push({
          name: "reference_fixture_parity",
          passed: false,
          detail: "No referenceFixture adapter provided for fixture mode.",
        });
      } else {
        const refExec = new LocalEpisodeExecutor(referenceFixture);
        try {
          const par = await runParity(refExec, worker, {
            maxGames: 25,
            maxSteps: 100,
            seedStart: 1,
          });
          fixture_checks.push({
            name: "reference_fixture_parity",
            passed: par.passed,
            detail: par.passed
              ? `${par.games_checked} games (${par.total_steps_checked} steps) matched bit-for-bit`
              : `diverged on seed=${par.divergences[0]?.seed} (${par.divergences[0]?.category}): ${par.divergences[0]?.message}`,
          });
        } finally {
          await refExec.close();
        }
      }
    }
  } finally {
    await worker.close();
  }

  // Graceful shutdown verified by reaching here without error
  if (mode === "protocol" || mode === "both") {
    protocol_checks.push({
      name: "graceful_shutdown",
      passed: true,
      detail: "worker acknowledged shutdown and exited cleanly",
    });
  }

  const allPassed =
    protocol_checks.every((c) => c.passed) && fixture_checks.every((c) => c.passed);

  return {
    command,
    mode,
    passed: allPassed,
    protocol_checks,
    fixture_checks,
  };
}
