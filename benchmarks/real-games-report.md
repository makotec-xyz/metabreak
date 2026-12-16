# Metabreak Real-World Adapter Proof (4 Real Games)

To prove Metabreak works out-of-the-box on real strategy engines we did **not** write for Metabreak, we wrapped **4 real games** across **JS/TS (in-process)** and **Python + C99 (Protocol v1 TCP/NDJSON worker)** and ran `metabreak check` + `metabreak hunt` + `metabreak replay`.

## Summary Table

| Game | Runtime / Transport | Players | Adapter LOC | Steps/s | Determinism | Real Findings (`2s` hunt + `check`) |
| :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| **`chess.js`** *(BSD-2-Clause npm)* | JS/TS (in-process) | 2P | `82` | `4,679` | **PASS** (10/10) | Caught `92.5%` random-play stall rate (`max_steps=120`); hunted **4-ply repetition cycle** (`step 50 → 54`) + **17-ply cooperative checkmate** (`score=183`). |
| **`reversi`** *(MIT npm)* | JS/TS (in-process) | 2P | `80` | `37,457` | **PASS** (10/10) | `0` failures, `0%` stalls; hunted **58-step win** (`score=41`) + **57/64-disc blowout** (`max_score=57`); balanced random-play seat CIs (`46.7%` vs `45.0%`, `n=120`). |
| **`splendor-puffer`** *(C99 PufferLib)* | Python + C99 (Protocol v1 TCP) | 2P | `91` | `11,719` | **PASS** (10/10) | `0` failures, `0%` stalls; hunted **67-step win (`16 VP`)** + **`22 VP` max score** (`seed=162`); Seat 0 `45.0%` vs Seat 1 `54.2%` (`n=120`). |
| **`archia`** *(4P C99 Hex Wargame)* | Python + C99 (Protocol v1 TCP) | 4P | `93` | `7,972` | **FAIL (9/10)** | **REAL ENGINE BUG CAUGHT & REPRODUCED:** `9/10` cross-episode determinism mismatches in `archia.h` `reset_game_with_seed()` (stale `pending_bld` state depends on prior-episode history; reproduced via `metabreak replay` running two consecutive executions on the same worker). Hunted **108-step win** + **`12 VP` max score**. |

## Key Takeaways

1. **80–93 LOC per real game (~4–6 min integration):** Every engine — from FIDE Chess and Othello to 2P C99 Splendor and a 4P 37-hex wargame — wrapped cleanly into `PortableAdapter` with zero engine modifications.
2. **Real bugs caught immediately:** On `archia` (a 2,400-LOC C99 engine already used for 63.9M-step RL runs), Metabreak's back-to-back determinism verifier caught a genuine cross-episode state leak on `seed=1` (stale `pending_bld` in `archia.h`) and produced an `ExactTrace v2` that reproduced `status: REPRODUCED` on replay.
3. **Zero-overhead in-process JS + high-speed remote Python/C99:** Pure JS `reversi` hit `37,457 steps/s`; C99 Splendor over the Protocol v1 Python loopback TCP worker hit `11,719 steps/s` with zero framing or serialization bottlenecks.

## Reproducing Locally

```bash
# Install open-source MIT JS engines in a scratch directory
mkdir -p /tmp/metabreak-real-games && cd /tmp/metabreak-real-games
npm init -y && npm install chess.js reversi

# Run Metabreak check + hunt on Chess & Reversi
cd /path/to/metabreak
node dist/cli.js hunt benchmarks/adapters/chess-js.adapter.ts --games 40 --seconds 2 --max-steps 120 --mode cooperative
node dist/cli.js hunt benchmarks/adapters/reversi-js.adapter.ts --games 120 --seconds 2 --max-steps 80 --mode vs_random

# Run Metabreak over Protocol v1 Python worker on Splendor & Archia
node dist/cli.js hunt --cmd "$SPLENDOR_PY workers/python/metabreak_worker.py benchmarks/adapters/splendor_puffer_adapter.py" --games 120 --seconds 2 --max-steps 260
node dist/cli.js hunt --cmd "$SPLENDOR_PY workers/python/metabreak_worker.py benchmarks/adapters/archia_c99_adapter.py" --games 64 --seconds 2 --max-steps 260
```
