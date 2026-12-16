extends SceneTree
## Metabreak Protocol v1 Remote Worker — Pure GDScript 4 (experimental / unverified-binary).
## Connects over ephemeral loopback TCP (`METABREAK_HOST`, `METABREAK_PORT`, `METABREAK_NONCE`)
## for synchronous RefCounted pure-rules game adapters (no scene-tree nodes/timers required).
##
## Usage:
##   godot --headless --script workers/godot/metabreak_worker.gd -- res://workers/godot/nim_fixture.gd

const PROTOCOL_VERSION := "1"
const MAX_LINE_BYTES := 8 * 1024 * 1024

var _peer := StreamPeerTCP.new()
var _recv_buf := PackedByteArray()
var _adapter: Object = null


static func _imul32(a: int, b: int) -> int:
	return ((a & 0xFFFFFFFF) * (b & 0xFFFFFFFF)) & 0xFFFFFFFF


static func _mix_seed(seed_val: int, salt: int) -> int:
	var h := _imul32(((seed_val & 0xFFFFFFFF) ^ 0x9E3779B9) & 0xFFFFFFFF, 0x85EBCA6B)
	h = _imul32((h ^ (salt & 0xFFFFFFFF)) & 0xFFFFFFFF, 0xC2B2AE35)
	return (h ^ (h >> 16)) & 0xFFFFFFFF


class SeededRng:
	var state: int

	func _init(seed_val: int) -> void:
		state = seed_val & 0xFFFFFFFF

	func next_word() -> int:
		state = (state + 0x6D2B79F5) & 0xFFFFFFFF
		var t: int = (((state ^ (state >> 15)) & 0xFFFFFFFF) * ((1 | state) & 0xFFFFFFFF)) & 0xFFFFFFFF
		var u: int = (((t ^ (t >> 7)) & 0xFFFFFFFF) * ((61 | t) & 0xFFFFFFFF)) & 0xFFFFFFFF
		t = ((t + u) & 0xFFFFFFFF) ^ t
		return (t ^ (t >> 14)) & 0xFFFFFFFF

	func next_int(max_val: int) -> int:
		if max_val <= 1:
			return 0
		return (next_word() * max_val) >> 32


static func _canonical_json(value: Variant) -> String:
	if value == null:
		return "null"
	match typeof(value):
		TYPE_BOOL:
			return "true" if value else "false"
		TYPE_INT:
			return str(value)
		TYPE_FLOAT:
			if is_nan(value) or is_inf(value):
				push_error("Non-finite float in canonical JSON")
				return "null"
			if value == 0.0:
				return "0"
			if value == floor(value) and abs(value) <= 9007199254740991.0:
				return str(int(value))
			return JSON.stringify(value)
		TYPE_STRING:
			return JSON.stringify(value)
		TYPE_ARRAY:
			var parts := PackedStringArray()
			for item in value:
				parts.append(_canonical_json(item))
			return "[" + ",".join(parts) + "]"
		TYPE_DICTIONARY:
			var keys: Array = value.keys()
			keys.sort()
			var parts := PackedStringArray()
			for k in keys:
				parts.append(JSON.stringify(str(k)) + ":" + _canonical_json(value[k]))
			return "{" + ",".join(parts) + "}"
		_:
			return JSON.stringify(str(value))


func _send(obj: Dictionary) -> void:
	var bytes := (JSON.stringify(obj) + "\n").to_utf8_buffer()
	_peer.put_data(bytes)


func _read_line(blocking: bool) -> Variant:
	while true:
		var nl := _recv_buf.find(10)
		if nl >= 0:
			if nl > MAX_LINE_BYTES:
				_send({"type": "error", "message": "Inbound line exceeded MAX_LINE_BYTES."})
				return ""
			var line := _recv_buf.slice(0, nl).get_string_from_utf8().strip_edges()
			_recv_buf = _recv_buf.slice(nl + 1)
			return line
		if _recv_buf.size() > MAX_LINE_BYTES:
			_send({"type": "error", "message": "Inbound line exceeded MAX_LINE_BYTES."})
			return ""
		_peer.poll()
		var avail := _peer.get_available_bytes()
		if avail > 0:
			var chunk := _peer.get_data(avail)
			if chunk[0] == OK:
				_recv_buf.append_array(chunk[1])
				continue
		if not blocking:
			return null
		if _peer.get_status() != StreamPeerTCP.STATUS_CONNECTED:
			return ""
		OS.delay_msec(1)
	return ""


func _run_episode(req: Dictionary) -> Dictionary:
	var req_id: String = str(req["request_id"])
	var seed_val: int = int(req["seed"])
	var max_steps: int = int(req["max_steps"])
	var policy_mode: String = str(req["policy_mode"])
	var ev_level: String = str(req["evidence_level"])
	var need_decisions := ev_level != "summary"
	var need_transcript := ev_level == "transcript" or ev_level == "canonical_debug"

	var rng := SeededRng.new(int(req.get("rng_seed", _mix_seed(seed_val, 0x9E3779B9))))
	var state: Variant = _adapter.reset(seed_val)
	var init_canon := _canonical_json(_adapter.canonical_state(state)) if need_transcript else ""
	var last_canon := init_canon
	var decisions: Array = []
	var transcript: Array = []
	var req_decisions: Array = req.get("decisions", [])
	var steps_executed := 0

	for step in range(max_steps):
		var active: Variant = _adapter.actor(state)
		if active == null:
			var out: Dictionary = _adapter.outcome(state)
			if need_transcript:
				transcript.append({"step": step, "actor": null, "canonical_state": last_canon})
			return {
				"request_id": req_id,
				"seed": seed_val,
				"status": "terminal",
				"steps": step,
				"outcome": out,
				"winners": out.get("winners", []),
				"decisions": decisions if need_decisions else null,
				"initial_canonical_state": init_canon if need_transcript else null,
				"final_canonical_state": last_canon if need_transcript else null,
				"transcript": transcript if need_transcript else null,
			}

		var legal: Array = _adapter.legal(state)
		if legal.is_empty():
			return {
				"request_id": req_id,
				"seed": seed_val,
				"status": "failure",
				"steps": step,
				"outcome": null,
				"winners": [],
				"decisions": decisions if need_decisions else null,
				"failure": {
					"kind": "empty_legal_non_terminal",
					"signature": "empty_legal_non_terminal|legal|empty",
					"message": "legal() returned empty array while non-terminal.",
					"step": step,
				},
			}

		var legal_keys: Array[String] = []
		for act in legal:
			legal_keys.append(str(_adapter.action_key(state, act)))

		if policy_mode == "exact_decisions" and step >= req_decisions.size():
			break

		var chosen_idx := 0
		if policy_mode == "exact_decisions":
			var dec: Dictionary = req_decisions[step]
			chosen_idx = legal_keys.find(str(dec["key"]))
			if chosen_idx < 0 or int(dec["actor"]) != int(active):
				return {
					"request_id": req_id,
					"seed": seed_val,
					"status": "incomplete",
					"steps": step,
					"outcome": null,
					"winners": [],
					"decisions": decisions if need_decisions else null,
					"failure": {
						"kind": "exception",
						"signature": "exact_key_illegal|step",
						"message": "ExactTrace decision is not legal.",
						"step": step,
					},
				}
		else:
			chosen_idx = rng.next_int(legal.size())

		var chosen_key := legal_keys[chosen_idx]
		if need_transcript:
			var ev := {
				"step": step,
				"actor": int(active),
				"canonical_state": last_canon,
				"chosen_key": chosen_key,
			}
			if ev_level == "canonical_debug":
				var sorted_keys := legal_keys.duplicate()
				sorted_keys.sort()
				ev["sorted_legal_keys"] = sorted_keys
			transcript.append(ev)
		if need_decisions:
			decisions.append({"actor": int(active), "key": chosen_key})

		var nxt: Variant = _adapter.step(state, legal[chosen_idx])
		if nxt != null:
			state = nxt
		steps_executed = step + 1
		if need_transcript:
			last_canon = _canonical_json(_adapter.canonical_state(state))

	var final_actor: Variant = _adapter.actor(state)
	if final_actor == null:
		var out_f: Dictionary = _adapter.outcome(state)
		if need_transcript:
			transcript.append({"step": steps_executed, "actor": null, "canonical_state": last_canon})
		return {
			"request_id": req_id,
			"seed": seed_val,
			"status": "terminal",
			"steps": steps_executed,
			"outcome": out_f,
			"winners": out_f.get("winners", []),
			"decisions": decisions if need_decisions else null,
			"initial_canonical_state": init_canon if need_transcript else null,
			"final_canonical_state": last_canon if need_transcript else null,
			"transcript": transcript if need_transcript else null,
		}

	return {
		"request_id": req_id,
		"seed": seed_val,
		"status": "failure" if steps_executed >= max_steps else "incomplete",
		"steps": steps_executed,
		"outcome": null,
		"winners": [],
		"decisions": decisions if need_decisions else null,
		"initial_canonical_state": init_canon if need_transcript else null,
		"final_canonical_state": last_canon if need_transcript else null,
		"transcript": transcript if need_transcript else null,
	}


func _initialize() -> void:
	var args := OS.get_cmdline_user_args()
	var fixture_path := args[0] if args.size() > 0 else "res://workers/godot/nim_fixture.gd"
	var script_res := load(fixture_path)
	_adapter = script_res.new()

	var host := OS.get_environment("METABREAK_HOST")
	if host.is_empty():
		host = "127.0.0.1"
	var port := int(OS.get_environment("METABREAK_PORT"))
	var nonce := OS.get_environment("METABREAK_NONCE")

	_peer.connect_to_host(host, port)
	while _peer.get_status() == StreamPeerTCP.STATUS_CONNECTING:
		_peer.poll()
		OS.delay_msec(1)
	if _peer.get_status() != StreamPeerTCP.STATUS_CONNECTED:
		quit(1)
		return

	_send({
		"type": "hello",
		"nonce": nonce,
		"protocol_version": PROTOCOL_VERSION,
		"capabilities": {
			"name": _adapter.name,
			"players": _adapter.players,
			"has_action_key": true,
			"has_canonical_state": true,
			"has_cycle_key": false,
			"has_action_catalog": false,
			"randomness": _adapter.randomness,
			"protocol_version": PROTOCOL_VERSION,
			"supports_rng_self_test": true,
		},
	})

	var ready_line: Variant = _read_line(true)
	if typeof(ready_line) != TYPE_STRING or ready_line.is_empty():
		quit(0)
		return
	var ready_msg: Variant = JSON.parse_string(ready_line)
	if typeof(ready_msg) != TYPE_DICTIONARY or ready_msg.get("type", "") != "ready":
		quit(0)
		return

	while true:
		var line: Variant = _read_line(true)
		if typeof(line) != TYPE_STRING or line.is_empty():
			break
		var msg: Variant = JSON.parse_string(line)
		if typeof(msg) != TYPE_DICTIONARY:
			_send({"type": "error", "message": "Inbound message must be a JSON object."})
			break
		var mtype: String = str(msg.get("type", ""))
		if mtype == "shutdown":
			break
		elif mtype == "rng_test":
			var vectors: Array = []
			for s in msg.get("seeds", []):
				var rng := SeededRng.new(int(s))
				var w0 := rng.next_word()
				var n1_ok := rng.next_int(1) == 0
				vectors.append({
					"seed": int(s),
					"words": [w0, rng.next_word(), rng.next_word(), rng.next_word()],
					"n1_no_draw_ok": n1_ok,
				})
			_send({"type": "rng_test_result", "vectors": vectors})
		elif mtype == "run_batch":
			var batch_id: String = str(msg["batch_id"])
			var cancelled := false
			for req in msg["requests"]:
				var ctrl: Variant = _read_line(false)
				if typeof(ctrl) == TYPE_STRING and not ctrl.is_empty():
					var cm: Variant = JSON.parse_string(ctrl)
					if typeof(cm) == TYPE_DICTIONARY and cm.get("type") == "cancel" and cm.get("batch_id") == batch_id:
						cancelled = true
						break
				var res := _run_episode(req)
				_send({
					"type": "episode_result",
					"batch_id": batch_id,
					"request_id": str(req["request_id"]),
					"result": res,
				})
			_send({"type": "batch_done", "batch_id": batch_id, "cancelled": cancelled})

	_peer.disconnect_from_host()
	quit(0)
