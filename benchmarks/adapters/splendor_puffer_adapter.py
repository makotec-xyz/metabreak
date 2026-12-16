"""Real-World Adapter #3: Official 2P Splendor (C99 PufferLib Ocean env via Python worker).

Run with:
  SPLENDOR_PUFFER_ROOT=../splendor-puffer $SPLENDOR_PY \
    workers/python/metabreak_worker.py benchmarks/adapters/splendor_puffer_adapter.py
"""

from __future__ import annotations

import hashlib
import os
import sys
from pathlib import Path
from typing import Any

import numpy as np

SPLENDOR_ROOT = os.environ.get(
    "SPLENDOR_PUFFER_ROOT",
    str((Path(__file__).resolve().parents[3] / "splendor-puffer")),
)
if SPLENDOR_ROOT not in sys.path:
    sys.path.insert(0, SPLENDOR_ROOT)

from env.splendor_env import NUM_ACTIONS, SplendorEnv  # noqa: E402


class SplendorMetabreakAdapter:
    name = "splendor-puffer (Real 2P C99 Splendor)"
    players = 2
    randomness = "deterministic"

    def __init__(self) -> None:
        self._env = SplendorEnv(num_envs=1, opponent="external", auto_reset=False, seed=1)
        self._obs: np.ndarray | None = None
        self._done = False
        self._active = 0
        self._steps = 0

    def reset(self, seed: int) -> dict[str, Any]:
        s = abs(int(seed)) % 2_000_000_000
        self._obs, _ = self._env.reset_deals([s], [0])
        active, _learner, dones = self._env.get_turn_info()
        self._active = int(active[0])
        self._done = bool(dones[0] != 0)
        self._steps = 0
        return {"seed": s, "steps": 0}

    def actor(self, _state: dict[str, Any]) -> int | None:
        return None if self._done else self._active

    def legal(self, _state: dict[str, Any]) -> list[int]:
        assert self._obs is not None
        mask = self._obs[0, -NUM_ACTIONS:]
        return [int(i) for i in np.flatnonzero(mask > 0.5)]

    def action_key(self, _state: dict[str, Any], action: int) -> str:
        return f"a{action}"

    def step(self, state: dict[str, Any], action: int) -> dict[str, Any]:
        act = np.array([int(action)], dtype=np.int32)
        alive = np.array([1], dtype=np.uint8)
        self._obs, _, _, _, _ = self._env.step_masked(act, alive)
        active, _learner, dones = self._env.get_turn_info()
        self._active = int(active[0])
        self._done = bool(dones[0] != 0)
        self._steps += 1
        state["steps"] = self._steps
        return state

    def outcome(self, _state: dict[str, Any]) -> dict[str, Any] | None:
        if not self._done:
            return None
        info = self._env.get_last_episode_info(0)
        p0 = int(info.get("points_self", 0))
        p1 = int(info.get("points_opp", 0))
        if info.get("win", 0.0) > 0.5:
            winners = [0]
        elif info.get("loss", 0.0) > 0.5:
            winners = [1]
        else:
            winners = [0, 1]
        return {"scores": [p0, p1], "winners": winners}

    def canonical_state(self, _state: dict[str, Any]) -> dict[str, Any]:
        assert self._obs is not None
        h = hashlib.blake2b(self._obs[0].tobytes(), digest_size=12).hexdigest()
        return {"active": self._active, "done": self._done, "obs_hash": h, "steps": self._steps}

    def fingerprint(self, state: dict[str, Any]) -> str:
        c = self.canonical_state(state)
        return f"s{c['steps']}:a{c['active']}:{c['obs_hash']}"


adapter = SplendorMetabreakAdapter()
