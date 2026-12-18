# Wrapping Real Browser / DOM Games for Headless Metabreak

**Rule #1:** NEVER write a duplicate "toy mirror" of your game rules. Always import and execute your real transition/tick functions.

When wrapping a browser/Canvas/jQuery/Three.js game in Node (`metabreak check` / `metabreak hunt`), apply this minimal 20-line shim **before** dynamically importing your game modules:

```js
import { Window } from "happy-dom"; // or lightweight Proxy stub

const win = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: win,
  document: win.document,
  HTMLElement: win.HTMLElement,
  Node: win.Node,
  Event: win.Event,
  CustomEvent: win.CustomEvent,
  location: win.location,
  localStorage: win.localStorage,
  requestAnimationFrame: () => 0,
  cancelAnimationFrame: () => {},
});

// Seed Math.random inside reset(seed) for deterministic replay
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Dynamically import real game code AFTER globals are installed
const { resetGame, stepTick } = await import("./src/game.js");
```

## Notes from Real OSS Dogfooding (`server-survival`, `Evolve`)
1. **Virtual clocks are safe:** If your game uses `Date.now()`, you may freeze/virtualize `globalThis.Date` inside your adapter — Metabreak captures `RealDate` at startup so `generated_at` timestamps stay accurate.
2. **`--json` stdout is isolated:** Metabreak redirects `console.log` / `process.stdout.write` to `stderr` whenever `--json` or `mcp` is active, so game logs won't corrupt machine-readable output.
3. **Arcade / wave games:** Wrap at the macro-decision boundary (e.g., placing/upgrading towers or buying upgrades every `N` fixed physics ticks) and implement `actionCatalog()` so `hunt` flags unreachable/dead upgrades automatically.
