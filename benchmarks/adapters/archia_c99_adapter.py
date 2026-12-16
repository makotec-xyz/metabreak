"""Real-World Adapter #4: ARCHIA (Real 4P Asymmetric Hex Wargame C99 PufferLib env).

Run with:
  /home/oswin/Projects/makotec/splendor-puffer/.venv/bin/python \
    workers/python/metabreak_worker.py benchmarks/adapters/archia_c99_adapter.py
"""

from __future__ import annotations

import hashlib
import os
import sys
from typing import Any

import numpy as np

ARCHIA_ENV_PARENT = os.environ.get("ARCHIA_ENV_PARENT", "/tmp/metabreak-real-games")
if ARCHIA_ENV_PARENT not in sys.path:
    sys.path.insert(0, ARCHIA_ENV_PARENT)

from archia_env.archia_env import ArchiaEnv, NUM_ACTIONS  # noqa: E402


class ArchiaMetabreakAdapter:
    name = "archia (Real 4P C99 Hex Wargame)"
    players = 4
    randomness = "deterministic"

    def __init__(self) -> None:
        self._env = ArchiaEnv(
            num_envs=1,
            opponent="external",
            faction_mode="random",
            auto_reset=False,
            seed=1,
        )
        self._obs: np.ndarray | None = None
        self._done = False
        self._active = 0
        self._steps = 0

    def reset(self, seed: int) -> dict[str, Any]:
        s = abs(int(seed)) % 2_000_000_000
        self._obs, _ = self._env.reset_games(seeds=[s], seats=[0])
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
        st = self._env.get_last_stats(0)
        vps = [int(v) for v in st["vps"]]
        win_shares = [float(w) for w in st["win_share"]]
        best_share = max(win_shares)
        winners = [i for i, w in enumerate(win_shares) if w == best_share and w > 0.0]
        return {"scores": vps, "winners": winners}

    def canonical_state(self, _state: dict[str, Any]) -> dict[str, Any]:
        assert self._obs is not None
        h = hashlib.blake2b(self._obs[0].tobytes(), digest_size=12).hexdigest()
        return {"active": self._active, "done": self._done, "obs_hash": h, "steps": self._steps}

    def fingerprint(self, state: dict[str, Any]) -> str:
        c = self.canonical_state(state)
        return f"s{c['steps']}:a{c['active']}:{c['obs_hash']}"


adapter = ArchiaMetabreakAdapter()
