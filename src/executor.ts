import { type ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";
import type { FailureKind, PortableAdapter, RandomnessMode } from "./adapter.js";
import { deriveWinners, runCanonicalEpisode, validateOutcome } from "./episode.js";
import {
  type EpisodeExecutionResult,
  type EpisodeRequest,
  type HostToWorkerMessage,
  PROTOCOL_VERSION,
  ProtocolError,
  type RngVectorResult,
  type WorkerCapabilities,
  type WorkerToHostMessage,
} from "./protocol.js";
import { GOLDEN_MULBERRY32_VECTORS, SeededRng } from "./rng.js";

const VALID_RANDOMNESS_MODES = new Set<RandomnessMode>(["deterministic", "seeded", "tape_driven"]);
const VALID_FAILURE_KINDS = new Set<FailureKind>([
  "exception",
  "empty_legal_non_terminal",
  "invalid_actor",
  "invalid_outcome",
  "duplicate_action_key",
  "non_deterministic",
  "stall_limit",
  "protocol_error",
]);

export interface CloseResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
}

export interface EpisodeExecutor {
  capabilities(): WorkerCapabilities;
  execute(
    requests: readonly EpisodeRequest[],
    signal?: AbortSignal
  ): AsyncIterable<EpisodeExecutionResult>;
  runRngSelfTest?(seeds: readonly number[]): Promise<RngVectorResult[]>;
  lastBatchWasCancelled?(): boolean;
  close(): Promise<CloseResult>;
}

/**
 * Validates every untrusted worker EpisodeExecutionResult against its originating
 * EpisodeRequest and worker capabilities before yielding (P0-1 fail-closed gate).
 */
export function validateEpisodeResult(
  raw: unknown,
  req: EpisodeRequest,
  caps: WorkerCapabilities
): EpisodeExecutionResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ProtocolError(`Worker returned non-object result for request "${req.request_id}".`);
  }
  const r = raw as Record<string, unknown>;
  if (r.request_id !== req.request_id) {
    throw new ProtocolError(
      `Nested result request_id="${String(r.request_id)}" does not match envelope "${req.request_id}".`
    );
  }
  if (r.seed !== req.seed) {
    throw new ProtocolError(
      `Nested result seed=${String(r.seed)} does not match requested seed=${req.seed}.`
    );
  }
  if (r.status !== "terminal" && r.status !== "failure" && r.status !== "incomplete") {
    throw new ProtocolError(`Invalid result status="${String(r.status)}" for "${req.request_id}".`);
  }
  if (
    typeof r.steps !== "number" ||
    !Number.isInteger(r.steps) ||
    r.steps < 0 ||
    r.steps > req.max_steps
  ) {
    throw new ProtocolError(
      `Invalid result steps=${String(r.steps)} (expected integer 0..${req.max_steps}).`
    );
  }
  if (!Array.isArray(r.winners)) {
    throw new ProtocolError(`Result winners must be an array for "${req.request_id}".`);
  }
  const seenW = new Set<number>();
  for (const w of r.winners) {
    if (typeof w !== "number" || !Number.isInteger(w) || w < 0 || w >= caps.players || seenW.has(w)) {
      throw new ProtocolError(`Invalid/duplicate winner index ${String(w)} in result "${req.request_id}".`);
    }
    seenW.add(w);
  }

  if (r.status === "terminal") {
    const out = r.outcome as EpisodeExecutionResult["outcome"];
    const outErr = validateOutcome(out, caps.players);
    if (outErr || !out) {
      throw new ProtocolError(`Terminal result has invalid outcome: ${outErr ?? "null"}`);
    }
    // P0-1 fix: result.winners MUST equal deriveWinners(result.outcome) element-by-element!
    const expectedWinners = deriveWinners(out, caps.players);
    const gotWinners = r.winners as number[];
    if (
      gotWinners.length !== expectedWinners.length ||
      gotWinners.some((w, idx) => w !== expectedWinners[idx])
    ) {
      throw new ProtocolError(
        `Result winners=${JSON.stringify(gotWinners)} contradicts deriveWinners(outcome)=${JSON.stringify(
          expectedWinners
        )} for "${req.request_id}".`
      );
    }
  } else {
    if (r.outcome !== null && r.outcome !== undefined) {
      throw new ProtocolError(`Non-terminal result (${r.status}) must have null outcome.`);
    }
    if ((r.winners as number[]).length !== 0) {
      throw new ProtocolError(`Non-terminal result (${r.status}) must have empty winners[].`);
    }
  }

  if (r.status === "failure") {
    const f = r.failure as Record<string, unknown> | undefined;
    if (
      !f ||
      typeof f !== "object" ||
      typeof f.kind !== "string" ||
      !VALID_FAILURE_KINDS.has(f.kind as FailureKind) ||
      typeof f.signature !== "string" ||
      typeof f.message !== "string" ||
      typeof f.step !== "number" ||
      !Number.isInteger(f.step)
    ) {
      throw new ProtocolError(`Failure result "${req.request_id}" has malformed failure payload.`);
    }
  }

  if (req.evidence_level !== "summary") {
    if (!Array.isArray(r.decisions)) {
      throw new ProtocolError(`Result "${req.request_id}" missing required decisions[] for evidence_level="${req.evidence_level}".`);
    }
    for (const d of r.decisions) {
      if (
        !d ||
        typeof d !== "object" ||
        Array.isArray(d) ||
        typeof (d as Record<string, unknown>).actor !== "number" ||
        !Number.isInteger((d as Record<string, unknown>).actor) ||
        ((d as Record<string, unknown>).actor as number) < 0 ||
        ((d as Record<string, unknown>).actor as number) >= caps.players ||
        typeof (d as Record<string, unknown>).key !== "string" ||
        ((d as Record<string, unknown>).key as string).length === 0
      ) {
        throw new ProtocolError(`Result "${req.request_id}" contains malformed decision entry.`);
      }
    }
  }

  const isResetFailure =
    r.status === "failure" &&
    r.failure &&
    typeof r.failure === "object" &&
    (r.failure as Record<string, unknown>).step === 0;

  if (
    (req.evidence_level === "transcript" || req.evidence_level === "canonical_debug") &&
    !isResetFailure
  ) {
    if (!Array.isArray(r.transcript) || typeof r.initial_canonical_state !== "string" || typeof r.final_canonical_state !== "string") {
      throw new ProtocolError(
        `Result "${req.request_id}" missing required transcript/canonical states for evidence_level="${req.evidence_level}".`
      );
    }
    // P1-2a fix: validate every nested transcript entry!
    for (let i = 0; i < r.transcript.length; i++) {
      const ev = r.transcript[i] as Record<string, unknown> | null;
      if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
        throw new ProtocolError(`Result "${req.request_id}" has non-object transcript[${i}].`);
      }
      if (typeof ev.step !== "number" || !Number.isInteger(ev.step) || ev.step < 0) {
        throw new ProtocolError(`Result "${req.request_id}" has invalid transcript[${i}].step.`);
      }
      if (
        ev.actor !== null &&
        (typeof ev.actor !== "number" || !Number.isInteger(ev.actor) || ev.actor < 0 || ev.actor >= caps.players)
      ) {
        throw new ProtocolError(`Result "${req.request_id}" has invalid transcript[${i}].actor.`);
      }
      if (typeof ev.canonical_state !== "string") {
        throw new ProtocolError(`Result "${req.request_id}" missing string transcript[${i}].canonical_state.`);
      }
      if (ev.chosen_key !== undefined && (typeof ev.chosen_key !== "string" || ev.chosen_key.length === 0)) {
        throw new ProtocolError(`Result "${req.request_id}" has invalid transcript[${i}].chosen_key.`);
      }
      if (req.evidence_level === "canonical_debug" && ev.actor !== null) {
        if (
          !Array.isArray(ev.sorted_legal_keys) ||
          ev.sorted_legal_keys.some((k) => typeof k !== "string" || k.length === 0)
        ) {
          throw new ProtocolError(
            `Result "${req.request_id}" missing valid sorted_legal_keys[] at transcript[${i}].`
          );
        }
      }
    }
  }

  return r as unknown as EpisodeExecutionResult;
}

export class LocalEpisodeExecutor<S = unknown, A = unknown> implements EpisodeExecutor {
  private readonly adapter: PortableAdapter<S, A>;
  private readonly caps: WorkerCapabilities;

  constructor(adapter: PortableAdapter<S, A>) {
    this.adapter = adapter;
    const catalog = adapter.actionCatalog ? [...adapter.actionCatalog()] : undefined;
    this.caps = {
      name: adapter.name,
      players: adapter.players,
      has_action_key: typeof adapter.actionKey === "function",
      has_canonical_state: typeof adapter.canonicalState === "function",
      has_cycle_key: typeof adapter.cycleKey === "function",
      has_action_catalog: typeof adapter.actionCatalog === "function",
      action_catalog: catalog,
      randomness: adapter.randomness ?? null,
      protocol_version: PROTOCOL_VERSION,
      supports_rng_self_test: true,
    };
  }

  capabilities(): WorkerCapabilities {
    return this.caps;
  }

  async *execute(
    requests: readonly EpisodeRequest[],
    signal?: AbortSignal
  ): AsyncIterable<EpisodeExecutionResult> {
    if (signal?.aborted) return;
    for (const req of requests) {
      if (signal?.aborted) break;
      yield runCanonicalEpisode(this.adapter, req);
    }
  }

  async runRngSelfTest(seeds: readonly number[]): Promise<RngVectorResult[]> {
    return seeds.map((seed) => {
      const rng = new SeededRng(seed);
      const w0 = rng.nextWord();
      const n1Val = rng.int(1); // MUST NOT draw!
      const w1 = rng.nextWord();
      const w2 = rng.nextWord();
      const w3 = rng.nextWord();
      return {
        seed,
        words: [w0, w1, w2, w3],
        n1_no_draw_ok: n1Val === 0,
      };
    });
  }

  async close(): Promise<CloseResult> {
    return { exitCode: 0, signal: null };
  }
}

export interface RemoteWorkerOptions {
  command: string;
  startupTimeoutMs?: number;
  batchTimeoutMs?: number;
  maxLineBytes?: number;
  cwd?: string;
}

/**
 * Persistent remote worker supervisor over ephemeral loopback TCP + byte-bounded UTF-8 NDJSON
 * + env-var session nonce (`METABREAK_HOST`, `METABREAK_PORT`, `METABREAK_NONCE`).
 */
export class RemoteWorkerExecutor implements EpisodeExecutor {
  private readonly server: net.Server;
  private readonly socket: net.Socket;
  private readonly child: ChildProcess;
  private readonly caps: WorkerCapabilities;
  private readonly batchTimeoutMs: number;
  private readonly maxLineBytes: number;
  private readonly stderrLogs: string[] = [];

  private rawBuf: Buffer = Buffer.alloc(0);
  private closed = false;
  private fatalError: Error | null = null;
  private batchCounter = 0;
  private lastCancelled = false;

  private activeBatch: {
    batchId: string;
    requestsById: Map<string, EpisodeRequest>;
    hostCancelled: boolean;
    queue: EpisodeExecutionResult[];
    waiter: (() => void) | null;
    done: boolean;
    error: Error | null;
  } | null = null;

  private rngWaiter: {
    resolve: (v: RngVectorResult[]) => void;
    reject: (e: Error) => void;
  } | null = null;

  private constructor(
    server: net.Server,
    socket: net.Socket,
    child: ChildProcess,
    caps: WorkerCapabilities,
    batchTimeoutMs: number,
    maxLineBytes: number,
    stderrLogs: string[]
  ) {
    this.server = server;
    this.socket = socket;
    this.child = child;
    this.caps = caps;
    this.batchTimeoutMs = batchTimeoutMs;
    this.maxLineBytes = maxLineBytes;
    this.stderrLogs = stderrLogs;

    this.socket.on("data", (chunk: Buffer) => this.onData(chunk));
    this.socket.on("error", (err) =>
      this.terminateWithFatal(new ProtocolError(`Worker socket error: ${err.message}`))
    );
    this.socket.on("close", () => {
      if (!this.closed) {
        this.terminateWithFatal(
          new ProtocolError(
            `Worker disconnected unexpectedly. Logs: ${this.stderrLogs.slice(-5).join(" | ")}`
          )
        );
      }
    });
    this.child.on("exit", (code, sig) => {
      if (!this.closed) {
        this.terminateWithFatal(
          new ProtocolError(
            `Worker process exited unexpectedly (code=${String(code)}, signal=${String(
              sig
            )}). Logs: ${this.stderrLogs.slice(-5).join(" | ")}`
          )
        );
      }
    });
  }

  static async connect(options: RemoteWorkerOptions): Promise<RemoteWorkerExecutor> {
    const startupTimeoutMs = options.startupTimeoutMs ?? 10000;
    const batchTimeoutMs = options.batchTimeoutMs ?? 30000;
    const maxLineBytes = options.maxLineBytes ?? 8 * 1024 * 1024;
    const nonce = crypto.randomBytes(16).toString("hex");
    const stderrLogs: string[] = [];

    const server = net.createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new ProtocolError("Failed to bind ephemeral loopback TCP port.");
    }

    const child = spawn(options.command, {
      shell: true,
      cwd: options.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...process.env,
        METABREAK_HOST: "127.0.0.1",
        METABREAK_PORT: String(addr.port),
        METABREAK_NONCE: nonce,
      },
    });

    const pushLog = (prefix: string, chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (!text) return;
      stderrLogs.push(`${prefix}:${text.slice(0, 300)}`);
      if (stderrLogs.length > 20) stderrLogs.shift();
    };
    child.stdout?.on("data", (d: Buffer) => pushLog("stdout", d));
    child.stderr?.on("data", (d: Buffer) => pushLog("stderr", d));

    try {
      const { socket, caps, leftover } = await new Promise<{
        socket: net.Socket;
        caps: WorkerCapabilities;
        leftover: Buffer;
      }>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new ProtocolError(
              `Worker startup handshake timed out after ${startupTimeoutMs}ms. Logs: ${stderrLogs
                .slice(-5)
                .join(" | ")}`
            )
          );
        }, startupTimeoutMs);

        child.once("exit", (code, sig) => {
          clearTimeout(timer);
          reject(
            new ProtocolError(
              `Worker exited before handshake (code=${String(code)}, signal=${String(
                sig
              )}). Logs: ${stderrLogs.slice(-5).join(" | ")}`
            )
          );
        });

        server.once("connection", (sock) => {
          sock.setNoDelay(true);
          let buf: Buffer = Buffer.alloc(0);
          const onHandshakeData = (chunk: Buffer) => {
            buf = Buffer.concat([buf, chunk]);
            const nl = buf.indexOf(0x0a);
            if (nl < 0) {
              if (buf.length > maxLineBytes) {
                clearTimeout(timer);
                sock.destroy();
                reject(new ProtocolError("Worker handshake line exceeded maxLineBytes."));
              }
              return;
            }
            if (nl > maxLineBytes) {
              clearTimeout(timer);
              sock.destroy();
              reject(new ProtocolError("Worker handshake line exceeded maxLineBytes."));
              return;
            }
            const line = buf.subarray(0, nl).toString("utf8").trim();
            const rest = buf.subarray(nl + 1);
            sock.off("data", onHandshakeData);
            clearTimeout(timer);

            let parsed: unknown;
            try {
              parsed = JSON.parse(line);
            } catch (err) {
              sock.destroy();
              reject(new ProtocolError(`Invalid JSON in worker hello: ${String(err)}`));
              return;
            }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              sock.destroy();
              reject(new ProtocolError("Worker hello must be a JSON object."));
              return;
            }
            const msg = parsed as Record<string, unknown>;
            if (msg.type !== "hello") {
              sock.destroy();
              reject(new ProtocolError(`Expected worker 'hello', got '${String(msg.type)}'.`));
              return;
            }
            if (msg.nonce !== nonce) {
              sock.destroy();
              reject(new ProtocolError("Worker session nonce mismatch (rejected)."));
              return;
            }
            if (msg.protocol_version !== PROTOCOL_VERSION) {
              sock.destroy();
              reject(
                new ProtocolError(
                  `Unsupported worker protocol_version="${String(
                    msg.protocol_version
                  )}" (expected "${PROTOCOL_VERSION}").`
                )
              );
              return;
            }
            const rawCaps = msg.capabilities as Record<string, unknown> | undefined;
            if (
              !rawCaps ||
              typeof rawCaps !== "object" ||
              typeof rawCaps.name !== "string" ||
              rawCaps.name.length === 0 ||
              typeof rawCaps.players !== "number" ||
              !Number.isInteger(rawCaps.players) ||
              rawCaps.players < 1
            ) {
              sock.destroy();
              reject(new ProtocolError("Worker hello missing valid capabilities."));
              return;
            }
            if (
              rawCaps.randomness !== null &&
              rawCaps.randomness !== undefined &&
              !VALID_RANDOMNESS_MODES.has(rawCaps.randomness as RandomnessMode)
            ) {
              sock.destroy();
              reject(
                new ProtocolError(
                  `Worker declared invalid randomness="${String(rawCaps.randomness)}".`
                )
              );
              return;
            }

            const readyMsg: HostToWorkerMessage = { type: "ready" };
            sock.write(JSON.stringify(readyMsg) + "\n");
            resolve({
              socket: sock,
              caps: rawCaps as unknown as WorkerCapabilities,
              leftover: rest,
            });
          };
          sock.on("data", onHandshakeData);
        });
      });

      const exec = new RemoteWorkerExecutor(
        server,
        socket,
        child,
        caps,
        batchTimeoutMs,
        maxLineBytes,
        stderrLogs
      );
      if (leftover.length > 0) {
        exec.onData(leftover);
      }
      return exec;
    } catch (err) {
      server.close();
      child.kill("SIGKILL");
      throw err;
    }
  }

  capabilities(): WorkerCapabilities {
    return this.caps;
  }

  lastBatchWasCancelled(): boolean {
    return this.lastCancelled;
  }

  private send(msg: HostToWorkerMessage): void {
    if (this.fatalError) throw this.fatalError;
    if (this.closed) throw new ProtocolError("Cannot send to closed worker.");
    this.socket.write(JSON.stringify(msg) + "\n");
  }

  private terminateWithFatal(err: Error): void {
    if (!this.fatalError) this.fatalError = err;
    this.rawBuf = Buffer.alloc(0);
    if (this.activeBatch) {
      this.activeBatch.error = err;
      this.activeBatch.done = true;
      this.activeBatch.waiter?.();
      this.activeBatch.waiter = null;
    }
    if (this.rngWaiter) {
      this.rngWaiter.reject(err);
      this.rngWaiter = null;
    }
    if (!this.closed) {
      this.socket.destroy();
    }
  }

  private onData(chunk: Buffer): void {
    if (this.fatalError) return;
    this.rawBuf = Buffer.concat([this.rawBuf, chunk]);

    let nl = this.rawBuf.indexOf(0x0a);
    while (nl >= 0) {
      if (nl > this.maxLineBytes) {
        this.terminateWithFatal(
          new ProtocolError(`Worker NDJSON line exceeded maxLineBytes (${this.maxLineBytes}).`)
        );
        return;
      }
      const lineBytes = this.rawBuf.subarray(0, nl);
      this.rawBuf = this.rawBuf.subarray(nl + 1);
      const line = lineBytes.toString("utf8").trim();
      if (line.length > 0) {
        this.handleLine(line);
        if (this.fatalError) return;
      }
      nl = this.rawBuf.indexOf(0x0a);
    }

    if (this.rawBuf.length > this.maxLineBytes) {
      this.terminateWithFatal(
        new ProtocolError(`Worker NDJSON incomplete line exceeded maxLineBytes (${this.maxLineBytes}).`)
      );
    }
  }

  private handleLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      this.terminateWithFatal(new ProtocolError(`Malformed NDJSON from worker: ${String(err)}`));
      return;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      this.terminateWithFatal(new ProtocolError("Worker NDJSON message must be a JSON object."));
      return;
    }
    const msg = parsed as WorkerToHostMessage;
    if (typeof (msg as { type?: unknown }).type !== "string") {
      this.terminateWithFatal(new ProtocolError("Worker NDJSON message missing string 'type'."));
      return;
    }

    if (msg.type === "episode_result") {
      if (!this.activeBatch || msg.batch_id !== this.activeBatch.batchId) {
        this.terminateWithFatal(
          new ProtocolError(`Unexpected episode_result for batch_id="${String(msg.batch_id)}".`)
        );
        return;
      }
      const origReq = this.activeBatch.requestsById.get(msg.request_id);
      if (!origReq) {
        this.terminateWithFatal(
          new ProtocolError(
            `Unexpected/duplicate request_id="${String(msg.request_id)}" in batch "${msg.batch_id}".`
          )
        );
        return;
      }
      let validated: EpisodeExecutionResult;
      try {
        validated = validateEpisodeResult(msg.result, origReq, this.caps);
      } catch (err) {
        this.terminateWithFatal(
          err instanceof ProtocolError ? err : new ProtocolError(String(err))
        );
        return;
      }
      this.activeBatch.requestsById.delete(msg.request_id);
      this.activeBatch.queue.push(validated);
      this.activeBatch.waiter?.();
      this.activeBatch.waiter = null;
      return;
    }

    if (msg.type === "batch_done") {
      if (!this.activeBatch || msg.batch_id !== this.activeBatch.batchId) {
        this.terminateWithFatal(
          new ProtocolError(`Unexpected batch_done for batch_id="${String(msg.batch_id)}".`)
        );
        return;
      }
      const workerClaimedCancelled = msg.cancelled === true;
      // P0-4: reject unsolicited cancelled:true when host never cancelled!
      if (workerClaimedCancelled && !this.activeBatch.hostCancelled) {
        this.terminateWithFatal(
          new ProtocolError(`Worker sent unsolicited batch_done(cancelled=true) for "${msg.batch_id}".`)
        );
        return;
      }
      if (!workerClaimedCancelled && this.activeBatch.requestsById.size > 0) {
        this.terminateWithFatal(
          new ProtocolError(
            `Worker sent batch_done with ${this.activeBatch.requestsById.size} missing episode results.`
          )
        );
        return;
      }
      this.lastCancelled = workerClaimedCancelled;
      this.activeBatch.done = true;
      this.activeBatch.waiter?.();
      this.activeBatch.waiter = null;
      return;
    }

    if (msg.type === "rng_test_result") {
      if (this.rngWaiter && Array.isArray(msg.vectors)) {
        const w = this.rngWaiter;
        this.rngWaiter = null;
        w.resolve(msg.vectors);
      } else {
        this.terminateWithFatal(new ProtocolError("Unexpected or malformed rng_test_result."));
      }
      return;
    }

    if (msg.type === "error") {
      this.terminateWithFatal(
        new ProtocolError(`Worker protocol error: ${String(msg.message ?? "unknown")}`)
      );
      return;
    }

    this.terminateWithFatal(
      new ProtocolError(`Unknown worker message type "${String((msg as { type?: unknown }).type)}".`)
    );
  }

  async *execute(
    requests: readonly EpisodeRequest[],
    signal?: AbortSignal
  ): AsyncIterable<EpisodeExecutionResult> {
    if (this.fatalError) throw this.fatalError;
    if (requests.length === 0) return;
    // P1-13: check pre-aborted signal before dispatch!
    if (signal?.aborted) {
      this.lastCancelled = true;
      return;
    }
    if (this.activeBatch) {
      throw new ProtocolError("Concurrent execute() calls on the same worker are not supported.");
    }

    const batchId = `b-${++this.batchCounter}`;
    const requestsById = new Map<string, EpisodeRequest>();
    for (const r of requests) {
      if (requestsById.has(r.request_id)) {
        throw new ProtocolError(`Duplicate request_id "${r.request_id}" in batch.`);
      }
      requestsById.set(r.request_id, r);
    }

    this.lastCancelled = false;
    this.activeBatch = {
      batchId,
      requestsById,
      hostCancelled: false,
      queue: [],
      waiter: null,
      done: false,
      error: null,
    };

    const onAbort = () => {
      if (this.activeBatch && this.activeBatch.batchId === batchId) {
        this.activeBatch.hostCancelled = true;
      }
      try {
        this.send({ type: "cancel", batch_id: batchId });
      } catch {
        // ignore if already closing
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      this.send({ type: "run_batch", batch_id: batchId, requests: [...requests] });

      while (true) {
        while (this.activeBatch.queue.length > 0) {
          yield this.activeBatch.queue.shift()!;
        }
        if (this.activeBatch.error) {
          throw this.activeBatch.error;
        }
        if (this.activeBatch.done) {
          break;
        }
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            const timeoutErr = new ProtocolError(
              `Worker batch "${batchId}" timed out after ${this.batchTimeoutMs}ms.`
            );
            // P1-13: invalidate session on timeout so timed-out batch can never contaminate next batch
            this.terminateWithFatal(timeoutErr);
            reject(timeoutErr);
          }, this.batchTimeoutMs);
          this.activeBatch!.waiter = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      const stillPending = this.activeBatch && !this.activeBatch.done && !this.activeBatch.error;
      this.activeBatch = null;
      if (stillPending) {
        // Caller broke out of iterator early before batch_done — invalidate session to prevent protocol desync
        this.terminateWithFatal(
          new ProtocolError(`Batch "${batchId}" was abandoned before batch_done.`)
        );
      }
    }
  }

  async runRngSelfTest(seeds: readonly number[]): Promise<RngVectorResult[]> {
    if (this.fatalError) throw this.fatalError;
    return new Promise<RngVectorResult[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.rngWaiter = null;
        const err = new ProtocolError("Worker rng_test timed out.");
        this.terminateWithFatal(err);
        reject(err);
      }, 5000);
      this.rngWaiter = {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      this.send({ type: "rng_test", seeds: [...seeds] });
    });
  }

  async close(): Promise<CloseResult> {
    if (this.closed) {
      return { exitCode: this.child.exitCode, signal: this.child.signalCode };
    }
    this.closed = true;
    try {
      if (!this.socket.destroyed) {
        this.socket.write(JSON.stringify({ type: "shutdown" } satisfies HostToWorkerMessage) + "\n");
      }
    } catch {
      // ignore
    }
    const res = await new Promise<CloseResult>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill("SIGKILL");
        resolve({ exitCode: this.child.exitCode, signal: "SIGKILL" });
      }, 1500);
      if (this.child.exitCode !== null || this.child.signalCode !== null) {
        clearTimeout(timer);
        resolve({ exitCode: this.child.exitCode, signal: this.child.signalCode });
        return;
      }
      this.child.once("exit", (code, sig) => {
        clearTimeout(timer);
        resolve({ exitCode: code, signal: sig });
      });
    });
    this.socket.destroy();
    this.server.close();
    return res;
  }
}

export function verifyGoldenRngVectors(results: readonly RngVectorResult[]): string[] {
  const errors: string[] = [];
  for (const expected of GOLDEN_MULBERRY32_VECTORS) {
    const got = results.find((r) => r.seed === expected.seed);
    if (!got) {
      errors.push(`Missing golden RNG result for seed ${expected.seed}.`);
      continue;
    }
    if (!got.n1_no_draw_ok) {
      errors.push(`RNG int(1) failed no-draw / zero-return rule for seed ${expected.seed}.`);
    }
    for (let i = 0; i < 4; i++) {
      if (got.words[i] !== expected.words[i]) {
        errors.push(
          `Golden Mulberry32 mismatch for seed ${expected.seed} word[${i}]: expected ${expected.words[i]}, got ${got.words[i]}.`
        );
      }
    }
  }
  return errors;
}
