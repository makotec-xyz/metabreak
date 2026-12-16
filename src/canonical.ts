/**
 * Compares two strings strictly by Unicode code point order (matching Python's
 * `sorted(keys)` even for astral characters like U+1F600 vs U+E000, unlike JS UTF-16 `<`).
 */
export function compareCodePoints(a: string, b: string): number {
  let ia = 0;
  let ib = 0;
  while (ia < a.length && ib < b.length) {
    const ca = a.codePointAt(ia)!;
    const cb = b.codePointAt(ib)!;
    if (ca !== cb) return ca < cb ? -1 : 1;
    ia += ca > 0xffff ? 2 : 1;
    ib += cb > 0xffff ? 2 : 1;
  }
  return a.length - b.length;
}

/**
 * Fail-closed recursively code-point-sorted canonical JSON serialization over a
 * restricted JSON value domain (null, boolean, finite number, string, Array,
 * plain Object). Rejects undefined, NaN, Infinity, -Infinity, functions,
 * symbols, BigInt, and non-plain objects (Date/Map/Set/RegExp/class instances).
 */
export function canonicalJson(value: unknown, seen?: Set<object>): string {
  if (value === null) return "null";

  const t = typeof value;
  if (t === "boolean") return value ? "true" : "false";
  if (t === "string") return JSON.stringify(value);
  if (t === "number") {
    if (!Number.isFinite(value as number)) {
      throw new Error(`Unsupported non-finite number in canonical JSON: ${String(value)}`);
    }
    const n = Object.is(value, -0) ? 0 : (value as number);
    return JSON.stringify(n);
  }
  if (t === "undefined" || t === "function" || t === "symbol" || t === "bigint") {
    throw new Error(`Unsupported ${t} value in canonical JSON.`);
  }

  const obj = value as object;
  const active = seen ?? new Set<object>();
  if (active.has(obj)) {
    throw new Error("Circular reference detected in canonical JSON.");
  }
  active.add(obj);

  try {
    if (Array.isArray(obj)) {
      const parts: string[] = [];
      for (let i = 0; i < obj.length; i++) {
        if (!(i in obj)) {
          throw new Error(`Sparse array hole at index ${i} is not allowed in canonical JSON.`);
        }
        parts.push(canonicalJson(obj[i], active));
      }
      return `[${parts.join(",")}]`;
    }

    const proto = Object.getPrototypeOf(obj);
    if (proto !== Object.prototype && proto !== null) {
      const ctorName =
        (obj as { constructor?: { name?: string } }).constructor?.name ?? "non-plain object";
      throw new Error(`Unsupported non-plain object (${ctorName}) in canonical JSON.`);
    }

    const rec = obj as Record<string, unknown>;
    const keys = Object.keys(rec).sort(compareCodePoints);
    const parts: string[] = [];
    for (const k of keys) {
      const v = rec[k];
      if (v === undefined) {
        throw new Error(`Object key "${k}" has unsupported undefined value in canonical JSON.`);
      }
      parts.push(`${JSON.stringify(k)}:${canonicalJson(v, active)}`);
    }
    return `{${parts.join(",")}}`;
  } finally {
    active.delete(obj);
  }
}

export class DuplicateActionKeyError extends Error {
  readonly duplicateKey: string;
  constructor(duplicateKey: string) {
    super(`Duplicate action key "${duplicateKey}" in legal() actions (action identity must be unique).`);
    this.name = "DuplicateActionKeyError";
    this.duplicateKey = duplicateKey;
  }
}

/**
 * Resolves unique semantic action keys for every legal action.
 * Uses custom `actionKey(state, action)` when provided, otherwise fail-closed
 * `canonicalJson(action)`. Rejects empty strings and duplicate keys.
 */
export function resolveActionKeys<S, A>(
  state: S,
  legalActions: readonly A[],
  customActionKey?: (state: S, action: A) => string
): string[] {
  const keys: string[] = new Array(legalActions.length);
  const seen = new Set<string>();

  for (let i = 0; i < legalActions.length; i++) {
    const raw = customActionKey
      ? customActionKey(state, legalActions[i])
      : canonicalJson(legalActions[i]);
    if (typeof raw !== "string" || raw.length === 0) {
      throw new Error(`Action at index ${i} produced an empty or non-string action key.`);
    }
    if (seen.has(raw)) {
      throw new DuplicateActionKeyError(raw);
    }
    seen.add(raw);
    keys[i] = raw;
  }

  return keys;
}

/**
 * Resolves a recorded semantic key against current legal keys with EXACT count === 1.
 * Returns the matched index, or -1 if missing or ambiguous (count !== 1).
 */
export function resolveExactActionKey(legalKeys: readonly string[], key: string): number {
  let found = -1;
  let count = 0;
  for (let i = 0; i < legalKeys.length; i++) {
    if (legalKeys[i] === key) {
      found = i;
      count++;
    }
  }
  return count === 1 ? found : -1;
}
