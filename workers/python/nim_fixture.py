"""Reference Python Nim 3-Pile fixture matching examples/nim-skew.ts bit-for-bit,
plus `buggy_adapter` with an injected pile-2 off-by-one bug for differential parity testing.
"""

from __future__ import annotations

from typing import Any


class NimFixtureAdapter:
    name = "Nim 3-Pile (Python Fixture)"
    players = 2
    randomness = "deterministic"

    def __init__(self, inject_bug: bool = False) -> None:
        self.inject_bug = inject_bug
        if inject_bug:
            self.name = "Nim 3-Pile (Python Buggy Accelerator)"

    def reset(self, seed: int) -> dict[str, Any]:
        shift = abs(int(seed)) % 3
        return {
            "piles": [3 + shift, 5, 7 - shift],
            "turnPlayer": 0,
            "moves": 0,
        }

    def actor(self, state: dict[str, Any]) -> int | None:
        return None if sum(state["piles"]) == 0 else state["turnPlayer"]

    def legal(self, state: dict[str, Any]) -> list[dict[str, Any]]:
        moves: list[dict[str, Any]] = []
        for p in range(3):
            count = state["piles"][p]
            for take in range(1, count + 1):
                moves.append({"pile": p, "take": take, "label": f"pile{p}:-{take}"})
        return moves

    def action_key(self, _state: dict[str, Any], action: dict[str, Any]) -> str:
        return f"take/{action['pile']}/{action['take']}"

    def step(self, state: dict[str, Any], action: dict[str, Any]) -> dict[str, Any]:
        piles = list(state["piles"])
        take = action["take"]
        # Intentional bug when inject_bug=True: on move >= 2 taking from pile 2 removes 1 extra stone if available
        if self.inject_bug and state["moves"] >= 2 and action["pile"] == 2 and piles[2] > take:
            take += 1
        piles[action["pile"]] -= take
        return {
            "piles": piles,
            "turnPlayer": 1 if state["turnPlayer"] == 0 else 0,
            "moves": state["moves"] + 1,
        }

    def outcome(self, state: dict[str, Any]) -> dict[str, Any] | None:
        if self.actor(state) is not None:
            return None
        winner = 1 if state["turnPlayer"] == 0 else 0
        score = 100 - state["moves"]
        return {
            "scores": [score, 0] if winner == 0 else [0, score],
            "winners": [winner],
        }

    def canonical_state(self, state: dict[str, Any]) -> dict[str, Any]:
        return {
            "moves": state["moves"],
            "piles": state["piles"],
            "turnPlayer": state["turnPlayer"],
        }

    def fingerprint(self, state: dict[str, Any]) -> str:
        p = state["piles"]
        return f"p{state['turnPlayer']}:[{p[0]},{p[1]},{p[2]}]:m{state['moves']}"


adapter = NimFixtureAdapter(inject_bug=False)
buggy_adapter = NimFixtureAdapter(inject_bug=True)
