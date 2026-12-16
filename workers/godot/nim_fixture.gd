extends RefCounted
## Reference Godot 4 pure-rules Nim 3-Pile fixture matching examples/nim-skew.ts.
## Experimental / unverified-binary (run with Godot 4 headless:
##   godot --headless --script workers/godot/metabreak_worker.gd -- res://workers/godot/nim_fixture.gd)

var name := "Nim 3-Pile (Godot 4 Fixture)"
var players := 2
var randomness := "deterministic"


func reset(seed_val: int) -> Dictionary:
	var shift := absi(seed_val) % 3
	return {
		"piles": [3 + shift, 5, 7 - shift],
		"turnPlayer": 0,
		"moves": 0,
	}


func actor(state: Dictionary) -> Variant:
	var p: Array = state["piles"]
	return null if (p[0] + p[1] + p[2]) == 0 else state["turnPlayer"]


func legal(state: Dictionary) -> Array:
	var moves: Array = []
	var piles: Array = state["piles"]
	for p in range(3):
		for take in range(1, int(piles[p]) + 1):
			moves.append({"pile": p, "take": take})
	return moves


func action_key(_state: Dictionary, action: Dictionary) -> String:
	return "take/%d/%d" % [int(action["pile"]), int(action["take"])]


func step(state: Dictionary, action: Dictionary) -> Dictionary:
	var next_piles: Array = state["piles"].duplicate()
	next_piles[int(action["pile"])] -= int(action["take"])
	return {
		"piles": next_piles,
		"turnPlayer": 1 if int(state["turnPlayer"]) == 0 else 0,
		"moves": int(state["moves"]) + 1,
	}


func outcome(state: Dictionary) -> Variant:
	if actor(state) != null:
		return null
	var winner := 1 if int(state["turnPlayer"]) == 0 else 0
	var score := 100 - int(state["moves"])
	return {
		"scores": [score, 0] if winner == 0 else [0, score],
		"winners": [winner],
	}


func canonical_state(state: Dictionary) -> Dictionary:
	return {
		"moves": state["moves"],
		"piles": state["piles"],
		"turnPlayer": state["turnPlayer"],
	}


func fingerprint(state: Dictionary) -> String:
	var p: Array = state["piles"]
	return "p%d:[%d,%d,%d]:m%d" % [state["turnPlayer"], p[0], p[1], p[2], state["moves"]]
