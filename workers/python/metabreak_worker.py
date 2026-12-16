#!/usr/bin/env python3
"""Metabreak Protocol v1 Remote Worker — 100% Python stdlib (zero pip dependencies).

Connects to the Metabreak TS control plane over ephemeral loopback TCP using
METABREAK_HOST, METABREAK_PORT, and METABREAK_NONCE environment variables.

Usage:
    python3 workers/python/metabreak_worker.py <module_or_file.py> [--attr adapter]
"""

from __future__ import annotations

import importlib.util
import json
import math
import os
import re
import select
import socket
import sys
from decimal import Decimal
from pathlib import Path
from typing import Any

PROTOCOL_VERSION = "1"
MAX_LINE_BYTES = 8 * 1024 * 1024  # 8 MiB per-line byte bound (P1-1)


def _imul32(a: int, b: int) -> int:
    return ((a & 0xFFFFFFFF) * (b & 0xFFFFFFFF)) & 0xFFFFFFFF


def mix_seed(seed: int, salt: int) -> int:
    """Exact 32-bit avalanche mix matching src/rng.ts."""
    h = _imul32(((seed & 0xFFFFFFFF) ^ 0x9E3779B9) & 0xFFFFFFFF, 0x85EBCA6B)
    h = _imul32((h ^ (salt & 0xFFFFFFFF)) & 0xFFFFFFFF, 0xC2B2AE35)
    return (h ^ (h >> 16)) & 0xFFFFFFFF


class SeededRng:
    """Exact Golden-Vector Mulberry32 matching src/rng.ts bit-for-bit."""

    def __init__(self, seed: int) -> None:
        self.state = seed & 0xFFFFFFFF

    def next_word(self) -> int:
        self.state = (self.state + 0x6D2B79F5) & 0xFFFFFFFF
        t = _imul32(self.state ^ (self.state >> 15), 1 | self.state)
        t = ((t + _imul32(t ^ (t >> 7), 61 | t)) & 0xFFFFFFFF) ^ t
        return (t ^ (t >> 14)) & 0xFFFFFFFF

    def int(self, max_val: int) -> int:
        if max_val <= 1:
            return 0
        return (self.next_word() * max_val) >> 32


def format_js_float(value: float) -> str:
    """Formats finite IEEE-754 float matching ES2015 JSON.stringify / Number.toString."""
    if not math.isfinite(value):
        raise ValueError(f"Unsupported non-finite float in canonical JSON: {value}")
    if value == 0.0:
        return "0"
    abs_v = abs(value)
    # Only use str(int(value)) within exact 2^53 safe integer range (P1-4 fix:
    # above 2^53, expand shortest round-trip repr(value) decimal digits so
    # 1.0000000000000001e18 -> "1000000000000000100" matching JS!)
    if value.is_integer() and abs_v <= 9007199254740991.0:
        return str(int(value))
    if 1e-6 <= abs_v < 1e21:
        s = format(Decimal(repr(value)), "f")
        if "." in s:
            s = s.rstrip("0").rstrip(".")
        return s
    # Scientific notation matching JS (e.g., 1e-7, 1e+21 — no leading zero in exponent)
    s = repr(value)
    m = re.match(r"^([^eE]+)[eE]([+-])0*(\d+)$", s)
    if m:
        mantissa, sign, exp = m.group(1), m.group(2), m.group(3)
        if "." in mantissa:
            mantissa = mantissa.rstrip("0").rstrip(".")
        return f"{mantissa}e{sign}{exp}"
    return s


def canonical_json(value: Any) -> str:
    """Fail-closed recursively code-point-sorted canonical JSON matching src/canonical.ts."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        return format_js_float(value)
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(canonical_json(x) for x in value) + "]"
    if type(value) is dict:
        keys = sorted(value.keys())  # Unicode code-point order (matches compareCodePoints in TS)
        parts = []
        for k in keys:
            if not isinstance(k, str):
                raise ValueError(f"Canonical JSON object key must be str, got {type(k).__name__}")
            parts.append(f"{json.dumps(k, ensure_ascii=False)}:{canonical_json(value[k])}")
        return "{" + ",".join(parts) + "}"
    raise ValueError(f"Unsupported type in canonical JSON: {type(value).__name__}")


class DuplicateActionKeyError(Exception):
    pass


def is_valid_seat(val: Any, players: int) -> bool:
    """Strict non-bool integer seat check (P1-9 fix)."""
    return not isinstance(val, bool) and isinstance(val, int) and 0 <= val < players


def resolve_action_keys(adapter: Any, state: Any, legal_actions: list[Any]) -> list[str]:
    custom = getattr(adapter, "action_key", None) or getattr(adapter, "actionKey", None)
    keys: list[str] = []
    seen: set[str] = set()
    for i, a in enumerate(legal_actions):
        raw = custom(state, a) if callable(custom) else canonical_json(a)
        if not isinstance(raw, str) or len(raw) == 0:
            raise ValueError(f"Action at index {i} produced empty/non-string key.")
        if raw in seen:
            raise DuplicateActionKeyError(f'Duplicate action key "{raw}" in legal() actions.')
        seen.add(raw)
        keys.append(raw)
    return keys


def get_canonical_state(adapter: Any, state: Any) -> str:
    fn = getattr(adapter, "canonical_state", None) or getattr(adapter, "canonicalState", None)
    if callable(fn):
        return canonical_json(fn(state))
    return canonical_json(str(adapter.fingerprint(state)))


def get_cycle_key(adapter: Any, state: Any) -> str:
    fn = getattr(adapter, "cycle_key", None) or getattr(adapter, "cycleKey", None)
    if callable(fn):
        return str(fn(state))
    return str(adapter.fingerprint(state))


def validate_outcome(out: Any, players: int) -> str | None:
    if not isinstance(out, dict):
        return "Terminal state (actor === None) returned null/invalid outcome."
    scores = out.get("scores")
    if not isinstance(scores, list) or len(scores) != players:
        return f"Outcome scores must be a list of length {players}."
    for i, s in enumerate(scores):
        if isinstance(s, bool) or not isinstance(s, (int, float)) or not math.isfinite(s):
            return f"Outcome scores[{i}] is not finite: {s!r}"
    winners = out.get("winners")
    if winners is not None:
        if not isinstance(winners, list):
            return "Outcome winners must be a list when provided."
        seen_w: set[int] = set()
        for w in winners:
            if not is_valid_seat(w, players):
                return f"Outcome winner index out of bounds: {w!r}"
            if w in seen_w:
                return f"Outcome winners contains duplicate seat index {w}."
            seen_w.add(w)
    return None


def derive_winners(out: dict[str, Any], players: int) -> list[int]:
    if out.get("winners") is not None:
        return list(out["winners"])
    scores = out["scores"]
    if players == 1:
        return [0] if scores[0] > 0 else []
    best = max(scores)
    return [i for i, s in enumerate(scores) if s == best]


def build_signature(kind: str, phase: str, msg: str) -> str:
    """Normalizes ONLY known volatile fields (step/seed/turn/actor), preserving rule IDs (P1-10)."""
    norm = re.sub(r"\b(step|seed|turn|actor)=\d+", r"\1=#", msg, flags=re.IGNORECASE)
    norm = re.sub(r"\b(at step|seed|turn)\s+\d+", r"\1 #", norm, flags=re.IGNORECASE)
    norm = re.sub(r"reset\(\d+\)", "reset(#)", norm)
    return f"{kind}|{phase}|{norm[:140]}"


def run_canonical_episode(adapter: Any, req: dict[str, Any]) -> dict[str, Any]:
    req_id = req["request_id"]
    seed = int(req["seed"])
    max_steps = int(req["max_steps"])
    policy_mode = req["policy_mode"]
    ev_level = req["evidence_level"]
    detect_cycles = bool(req.get("detect_cycles", False))
    collect_counts = bool(req.get("collect_action_counts", False))

    need_decisions = ev_level != "summary" or detect_cycles
    need_transcript = ev_level in ("transcript", "canonical_debug")
    need_canonical = need_transcript

    decisions: list[dict[str, Any]] = []
    controlled_genome: list[int] = []
    transcript: list[dict[str, Any]] = []
    offered_counts: dict[str, int] | None = {} if collect_counts else None
    selected_counts: dict[str, int] | None = {} if collect_counts else None

    rng = SeededRng(int(req.get("rng_seed", mix_seed(seed, 0x9E3779B9))))
    opp_rng = SeededRng(int(req.get("opp_rng_seed", mix_seed(seed, 0x517CC1B7))))
    players = int(adapter.players)
    hunt_mode = req.get("hunt_mode") or ("solo" if players == 1 else "vs_random")

    def fail(
        kind: str,
        phase: str,
        message: str,
        step: int,
        init_c: str | None = None,
        last_c: str | None = None,
    ) -> dict[str, Any]:
        return {
            "request_id": req_id,
            "seed": seed,
            "status": "failure",
            "steps": step,
            "outcome": None,
            "winners": [],
            "controlled_genome": controlled_genome if policy_mode == "genome" else None,
            "decisions": decisions if need_decisions else None,
            "failure": {
                "kind": kind,
                "signature": build_signature(kind, phase, message),
                "message": message,
                "step": step,
            },
            "initial_canonical_state": init_c,
            "final_canonical_state": last_c,
            "transcript": transcript if need_transcript else None,
            "offered_counts": offered_counts,
            "selected_counts": selected_counts,
        }

    try:
        state = adapter.reset(seed)
    except Exception as exc:
        return fail("exception", "reset", f"reset({seed}) threw: {exc}", 0)

    init_canon: str | None = None
    last_canon: str | None = None
    seen_cycles: dict[str, int] = {}
    first_cycle: dict[str, Any] | None = None

    try:
        if need_canonical:
            init_canon = get_canonical_state(adapter, state)
            last_canon = init_canon
        if detect_cycles:
            seen_cycles[get_cycle_key(adapter, state)] = 0
    except Exception as exc:
        return fail("exception", "initial_state", f"Initial state serialization threw: {exc}", 0)

    def finalize_terminal(steps: int) -> dict[str, Any]:
        try:
            out = adapter.outcome(state)
        except Exception as exc:
            return fail(
                "exception",
                "outcome",
                f"outcome() threw at step {steps}: {exc}",
                steps,
                init_canon,
                last_canon,
            )
        err_msg = validate_outcome(out, players)
        if err_msg:
            return fail("invalid_outcome", "outcome", err_msg, steps, init_canon, last_canon)
        if need_transcript:
            transcript.append({"step": steps, "actor": None, "canonical_state": last_canon})
        return {
            "request_id": req_id,
            "seed": seed,
            "status": "terminal",
            "steps": steps,
            "outcome": out,
            "winners": derive_winners(out, players),
            "controlled_genome": controlled_genome if policy_mode == "genome" else None,
            "decisions": decisions if need_decisions else None,
            "cycle": first_cycle,
            "initial_canonical_state": init_canon,
            "final_canonical_state": last_canon,
            "transcript": transcript if need_transcript else None,
            "offered_counts": offered_counts,
            "selected_counts": selected_counts,
        }

    steps_executed = 0
    controlled_cursor = 0
    req_decisions = req.get("decisions") or []
    req_genome = req.get("genome") or []

    for step in range(max_steps):
        try:
            active = adapter.actor(state)
        except Exception as exc:
            return fail(
                "exception",
                "actor",
                f"actor() threw at step {step}: {exc}",
                step,
                init_canon,
                last_canon,
            )

        if active is None:
            return finalize_terminal(step)

        if not is_valid_seat(active, players):
            return fail(
                "invalid_actor",
                "actor",
                f"actor() returned invalid seat {active!r} at step {step} (expected 0..{players - 1} or None).",
                step,
                init_canon,
                last_canon,
            )

        try:
            legal_actions = list(adapter.legal(state))
        except Exception as exc:
            return fail(
                "exception",
                "legal",
                f"legal() threw at step {step}: {exc}",
                step,
                init_canon,
                last_canon,
            )

        if len(legal_actions) == 0:
            return fail(
                "empty_legal_non_terminal",
                "legal",
                f"legal() returned empty array at step {step} while actor={active} (non-terminal).",
                step,
                init_canon,
                last_canon,
            )

        try:
            legal_keys = resolve_action_keys(adapter, state, legal_actions)
        except DuplicateActionKeyError as exc:
            return fail("duplicate_action_key", "actionKey", str(exc), step, init_canon, last_canon)
        except Exception as exc:
            return fail("exception", "actionKey", str(exc), step, init_canon, last_canon)

        if offered_counts is not None:
            for k in legal_keys:
                offered_counts[k] = offered_counts.get(k, 0) + 1

        if policy_mode == "exact_decisions" and step >= len(req_decisions):
            break

        if policy_mode == "exact_decisions":
            dec = req_decisions[step]
            if (
                not isinstance(dec, dict)
                or not is_valid_seat(dec.get("actor"), players)
                or not isinstance(dec.get("key"), str)
                or len(dec["key"]) == 0
            ):
                return fail(
                    "exception",
                    "exact_decision",
                    f"Malformed ExactTrace decision at step {step}.",
                    step,
                    init_canon,
                    last_canon,
                )
            if dec["actor"] != active:
                return {
                    "request_id": req_id,
                    "seed": seed,
                    "status": "incomplete",
                    "steps": step,
                    "outcome": None,
                    "winners": [],
                    "decisions": decisions if need_decisions else None,
                    "initial_canonical_state": init_canon,
                    "final_canonical_state": last_canon,
                    "transcript": transcript if need_transcript else None,
                    "failure": {
                        "kind": "invalid_actor",
                        "signature": "exact_actor_mismatch|step",
                        "message": f"ExactTrace actor mismatch at step {step}: expected {dec['actor']}, got {active}.",
                        "step": step,
                    },
                }
            matches = [i for i, k in enumerate(legal_keys) if k == dec["key"]]
            if len(matches) != 1:
                return {
                    "request_id": req_id,
                    "seed": seed,
                    "status": "incomplete",
                    "steps": step,
                    "outcome": None,
                    "winners": [],
                    "decisions": decisions if need_decisions else None,
                    "initial_canonical_state": init_canon,
                    "final_canonical_state": last_canon,
                    "transcript": transcript if need_transcript else None,
                    "failure": {
                        "kind": "exception",
                        "signature": "exact_key_illegal|step",
                        "message": f'ExactTrace action key "{dec["key"]}" is not uniquely legal at step {step}.',
                        "step": step,
                    },
                }
            chosen_idx = matches[0]
        elif policy_mode == "genome":
            is_ctrl = hunt_mode in ("solo", "cooperative_bound") or active == 0
            if is_ctrl:
                if controlled_cursor < len(req_genome):
                    chosen_idx = abs(int(req_genome[controlled_cursor])) % len(legal_actions)
                else:
                    chosen_idx = rng.int(len(legal_actions))
                controlled_genome.append(chosen_idx)
                controlled_cursor += 1
            else:
                chosen_idx = opp_rng.int(len(legal_actions))
        else:
            chosen_idx = rng.int(len(legal_actions))

        chosen_key = legal_keys[chosen_idx]
        if selected_counts is not None:
            selected_counts[chosen_key] = selected_counts.get(chosen_key, 0) + 1

        if need_transcript:
            ev: dict[str, Any] = {
                "step": step,
                "actor": active,
                "canonical_state": last_canon,
                "chosen_key": chosen_key,
            }
            if ev_level == "canonical_debug":
                ev["sorted_legal_keys"] = sorted(legal_keys)
            if detect_cycles:
                try:
                    ev["cycle_key"] = get_cycle_key(adapter, state)
                except Exception as exc:
                    return fail(
                        "exception",
                        "cycleKey",
                        f"cycleKey() threw at step {step}: {exc}",
                        step,
                        init_canon,
                        last_canon,
                    )
            transcript.append(ev)

        if need_decisions:
            decisions.append({"actor": active, "key": chosen_key})

        try:
            nxt = adapter.step(state, legal_actions[chosen_idx])
            if nxt is not None:
                state = nxt
        except Exception as exc:
            return fail(
                "exception",
                "step",
                f"step() threw at step {step}: {exc}",
                step + 1,
                init_canon,
                last_canon,
            )

        steps_executed = step + 1
        try:
            if need_canonical:
                last_canon = get_canonical_state(adapter, state)
            if detect_cycles and first_cycle is None:
                ck = get_cycle_key(adapter, state)
                if ck in seen_cycles:
                    first_cycle = {
                        "cycle_key": ck,
                        "start_step": seen_cycles[ck],
                        "end_step": steps_executed,
                        "decisions": list(decisions),
                    }
                else:
                    seen_cycles[ck] = steps_executed
        except Exception as exc:
            return fail(
                "exception",
                "post_step_state",
                f"Post-step state error: {exc}",
                steps_executed,
                init_canon,
                last_canon,
            )

    # Post-loop check (P1-8 & P1-9: ALWAYS validates non-bool actor, legal(), AND actionKey uniqueness!)
    try:
        final_actor = adapter.actor(state)
    except Exception as exc:
        return fail(
            "exception",
            "actor",
            f"actor() threw at step {steps_executed}: {exc}",
            steps_executed,
            init_canon,
            last_canon,
        )

    if final_actor is None:
        return finalize_terminal(steps_executed)

    if not is_valid_seat(final_actor, players):
        return fail(
            "invalid_actor",
            "actor",
            f"actor() returned invalid seat {final_actor!r} at step {steps_executed} (expected 0..{players - 1} or None).",
            steps_executed,
            init_canon,
            last_canon,
        )

    try:
        final_legal = list(adapter.legal(state))
        if len(final_legal) == 0:
            return fail(
                "empty_legal_non_terminal",
                "legal",
                f"legal() returned empty array at step {steps_executed} while actor={final_actor} (non-terminal).",
                steps_executed,
                init_canon,
                last_canon,
            )
        final_keys = resolve_action_keys(adapter, state, final_legal)
        if need_transcript:
            ev_end: dict[str, Any] = {
                "step": steps_executed,
                "actor": final_actor,
                "canonical_state": last_canon,
            }
            if ev_level == "canonical_debug":
                ev_end["sorted_legal_keys"] = sorted(final_keys)
            transcript.append(ev_end)
    except DuplicateActionKeyError as exc:
        return fail("duplicate_action_key", "actionKey", str(exc), steps_executed, init_canon, last_canon)
    except Exception as exc:
        return fail("exception", "actionKey", str(exc), steps_executed, init_canon, last_canon)

    if steps_executed >= max_steps:
        return {
            "request_id": req_id,
            "seed": seed,
            "status": "failure",
            "steps": steps_executed,
            "outcome": None,
            "winners": [],
            "controlled_genome": controlled_genome if policy_mode == "genome" else None,
            "decisions": decisions if need_decisions else None,
            "failure": {
                "kind": "stall_limit",
                "signature": "stall_limit|max_steps|#",
                "message": f"Game exceeded max_steps={max_steps} without reaching terminal state.",
                "step": steps_executed,
            },
            "cycle": first_cycle,
            "initial_canonical_state": init_canon,
            "final_canonical_state": last_canon,
            "transcript": transcript if need_transcript else None,
            "offered_counts": offered_counts,
            "selected_counts": selected_counts,
        }

    return {
        "request_id": req_id,
        "seed": seed,
        "status": "incomplete",
        "steps": steps_executed,
        "outcome": None,
        "winners": [],
        "controlled_genome": controlled_genome if policy_mode == "genome" else None,
        "decisions": decisions if need_decisions else None,
        "cycle": first_cycle,
        "initial_canonical_state": init_canon,
        "final_canonical_state": last_canon,
        "transcript": transcript if need_transcript else None,
        "offered_counts": offered_counts,
        "selected_counts": selected_counts,
    }


def load_python_adapter(file_path: str, attr: str = "adapter") -> Any:
    abs_path = Path(file_path).resolve()
    spec = importlib.util.spec_from_file_location("metabreak_user_adapter", abs_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Could not load Python module from {abs_path}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    if not hasattr(mod, attr):
        raise RuntimeError(f"Module {abs_path} has no attribute '{attr}'.")
    return getattr(mod, attr)


def main() -> None:
    if len(sys.argv) < 2:
        print("Usage: metabreak_worker.py <adapter.py> [--attr adapter]", file=sys.stderr)
        sys.exit(2)

    adapter_file = sys.argv[1]
    attr = "adapter"
    if "--attr" in sys.argv:
        idx = sys.argv.index("--attr")
        if idx + 1 < len(sys.argv):
            attr = sys.argv[idx + 1]

    adapter = load_python_adapter(adapter_file, attr)

    host = os.environ.get("METABREAK_HOST", "127.0.0.1")
    port = int(os.environ["METABREAK_PORT"])
    nonce = os.environ["METABREAK_NONCE"]

    has_action_key = callable(getattr(adapter, "action_key", None) or getattr(adapter, "actionKey", None))
    has_canonical_state = callable(getattr(adapter, "canonical_state", None) or getattr(adapter, "canonicalState", None))
    has_cycle_key = callable(getattr(adapter, "cycle_key", None) or getattr(adapter, "cycleKey", None))
    catalog_fn = getattr(adapter, "action_catalog", None) or getattr(adapter, "actionCatalog", None)
    has_catalog = callable(catalog_fn)
    catalog = list(catalog_fn()) if has_catalog else None

    capabilities = {
        "name": str(adapter.name),
        "players": int(adapter.players),
        "has_action_key": has_action_key,
        "has_canonical_state": has_canonical_state,
        "has_cycle_key": has_cycle_key,
        "has_action_catalog": has_catalog,
        "action_catalog": catalog,
        "randomness": getattr(adapter, "randomness", None),
        "protocol_version": PROTOCOL_VERSION,
        "supports_rng_self_test": True,
    }

    sock = socket.create_connection((host, port), timeout=10.0)
    sock.settimeout(None)
    recv_buf = bytearray()

    def send(obj: dict[str, Any]) -> None:
        payload = (json.dumps(obj, separators=(",", ":")) + "\n").encode("utf-8")
        sock.sendall(payload)

    def read_line(blocking: bool = True) -> str | None:
        while True:
            nl = recv_buf.find(b"\n")
            if nl >= 0:
                if nl > MAX_LINE_BYTES:
                    send({"type": "error", "message": f"Inbound line exceeded {MAX_LINE_BYTES} bytes."})
                    raise RuntimeError("Inbound NDJSON line exceeded MAX_LINE_BYTES")
                raw = bytes(recv_buf[:nl])
                del recv_buf[: nl + 1]
                return raw.decode("utf-8").strip()
            if len(recv_buf) > MAX_LINE_BYTES:
                send({"type": "error", "message": f"Inbound line exceeded {MAX_LINE_BYTES} bytes."})
                raise RuntimeError("Inbound NDJSON line exceeded MAX_LINE_BYTES")
            if not blocking:
                rlist, _, _ = select.select([sock], [], [], 0.0)
                if not rlist:
                    return None
            chunk = sock.recv(65536)
            if not chunk:
                return ""
            recv_buf.extend(chunk)

    send({
        "type": "hello",
        "nonce": nonce,
        "protocol_version": PROTOCOL_VERSION,
        "capabilities": capabilities,
    })

    ready_line = read_line(blocking=True)
    if not ready_line:
        sock.close()
        return
    try:
        ready_msg = json.loads(ready_line)
    except json.JSONDecodeError:
        send({"type": "error", "message": "Malformed JSON in ready handshake."})
        sock.close()
        return
    if not isinstance(ready_msg, dict) or ready_msg.get("type") != "ready":
        send({"type": "error", "message": "Handshake ready message must be a JSON object with type='ready'."})
        sock.close()
        return

    active_batch_id: str | None = None
    active_cancelled = False
    pending_msgs: list[dict[str, Any]] = []

    def poll_control() -> None:
        nonlocal active_cancelled
        while True:
            line = read_line(blocking=False)
            if line is None or line == "":
                break
            m = json.loads(line)
            if not isinstance(m, dict):
                send({"type": "error", "message": "Inbound message must be a JSON object."})
                raise RuntimeError("Non-object inbound message")
            if m.get("type") == "cancel":
                # P2 fix: ignore late/unknown cancel IDs so they cannot poison future batches
                if active_batch_id is not None and m.get("batch_id") == active_batch_id:
                    active_cancelled = True
            else:
                pending_msgs.append(m)

    try:
        while True:
            if pending_msgs:
                msg = pending_msgs.pop(0)
            else:
                line = read_line(blocking=True)
                if not line:
                    break
                msg = json.loads(line)

            if not isinstance(msg, dict):
                send({"type": "error", "message": "Inbound message must be a JSON object."})
                break

            mtype = msg.get("type")
            if mtype == "shutdown":
                break
            elif mtype == "cancel":
                # No active batch right now; ignore late cancel
                continue
            elif mtype == "rng_test":
                vectors = []
                for s in msg.get("seeds", []):
                    rng = SeededRng(int(s))
                    w0 = rng.next_word()
                    n1_ok = rng.int(1) == 0
                    w1 = rng.next_word()
                    w2 = rng.next_word()
                    w3 = rng.next_word()
                    vectors.append({
                        "seed": int(s),
                        "words": [w0, w1, w2, w3],
                        "n1_no_draw_ok": n1_ok,
                    })
                send({"type": "rng_test_result", "vectors": vectors})
            elif mtype == "run_batch":
                active_batch_id = msg["batch_id"]
                active_cancelled = False
                reqs = msg["requests"]
                for r in reqs:
                    poll_control()
                    if active_cancelled:
                        break
                    res = run_canonical_episode(adapter, r)
                    send({
                        "type": "episode_result",
                        "batch_id": active_batch_id,
                        "request_id": r["request_id"],
                        "result": res,
                    })
                finished_id = active_batch_id
                was_cancelled = active_cancelled
                active_batch_id = None
                active_cancelled = False
                send({"type": "batch_done", "batch_id": finished_id, "cancelled": was_cancelled})
    finally:
        sock.close()


if __name__ == "__main__":
    main()
