import { type ChildProcess, spawn } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";
import type { PortableAdapter } from "./adapter.js";
import { runCanonicalEpisode } from "./episode.js";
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

export interface EpisodeExecutor {
  capabilities(): WorkerCapabilities;
  execute(
    requests: readonly EpisodeRequest[],
    signal?: AbortSignal
  ): AsyncIterable<EpisodeExecutionResult>;
  runRngSelfTest?(seeds: readonly number[]): Promise<RngVectorResult[]>;
  close(): Promise<void>;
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

  async close(): Promise<void> {
    // No external resources for local executor
  }
}

export interface RemoteWorkerOptions {
  /** Shell command to start the worker (e.g. "python3 workers/python/metabreak_worker.py ..."). */
  command: string;
  /** Startup handshake timeout in ms (default: 10000). */
  startupTimeoutMs?: number;
  /** Per-batch inactivity timeout in ms (default: 30000). */
  batchTimeoutMs?: number;
  /** Max single NDJSON line length in bytes (default: 8 MiB). */
  maxLineBytes?: number;
  cwd?: string;
}

/**
 * Persistent remote worker supervisor over ephemeral loopback TCP + bounded UTF-8 NDJSON
 * + env-var session nonce (`METABREAK_HOST`, `METABREAK_PORT`, `METABREAK_NONCE`).
 * Worker stdout/stderr are drained as logs and never corrupt the protocol.
 */
export class RemoteWorkerExecutor implements EpisodeExecutor {
  private readonly server: net.Server;
  private readonly socket: net.Socket;
  private readonly child: ChildProcess;
  private readonly caps: WorkerCapabilities;
  private readonly batchTimeoutMs: number;
  private readonly maxLineBytes: number;
  private readonly stderrLogs: string[] = [];

  private buffer = "";
  private closed = false;
  private batchCounter = 0;
  private activeBatch: {
    batchId: string;
    expectedIds: Set<string>;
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
    this.socket.on("error", (err) => this.failActive(new ProtocolError(`Worker socket error: ${err.message}`)));
    this.socket.on("close", () => {
      if (!this.closed) {
        this.failActive(
          new ProtocolError(
            `Worker disconnected unexpectedly. Logs: ${this.stderrLogs.slice(-5).join(" | ")}`
          )
        );
      }
    });
    this.child.on("exit", (code, sig) => {
      if (!this.closed) {
        this.failActive(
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
        leftover: string;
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
          let buf = "";
          const onHandshakeData = (chunk: Buffer) => {
            buf += chunk.toString("utf8");
            if (buf.length > maxLineBytes) {
              clearTimeout(timer);
              sock.destroy();
              reject(new ProtocolError("Worker handshake exceeded max line size."));
              return;
            }
            const nl = buf.indexOf("\n");
            if (nl < 0) return;
            const line = buf.slice(0, nl).trim();
            const rest = buf.slice(nl + 1);
            sock.off("data", onHandshakeData);
            clearTimeout(timer);

            let msg: WorkerToHostMessage;
            try {
              msg = JSON.parse(line) as WorkerToHostMessage;
            } catch (err) {
              sock.destroy();
              reject(new ProtocolError(`Invalid JSON in worker hello: ${String(err)}`));
              return;
            }

            if (msg.type !== "hello") {
              sock.destroy();
              reject(new ProtocolError(`Expected worker 'hello', got '${String((msg as { type?: unknown }).type)}'.`));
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
                  `Unsupported worker protocol_version="${msg.protocol_version}" (expected "${PROTOCOL_VERSION}").`
                )
              );
              return;
            }
            if (!msg.capabilities || typeof msg.capabilities.name !== "string" || !Number.isInteger(msg.capabilities.players)) {
              sock.destroy();
              reject(new ProtocolError("Worker hello missing valid capabilities."));
              return;
            }

            const readyMsg: HostToWorkerMessage = { type: "ready" };
            sock.write(JSON.stringify(readyMsg) + "\n");
            resolve({ socket: sock, caps: msg.capabilities, leftover: rest });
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
        exec.onData(Buffer.from(leftover, "utf8"));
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

  private send(msg: HostToWorkerMessage): void {
    if (this.closed) throw new ProtocolError("Cannot send to closed worker.");
    this.socket.write(JSON.stringify(msg) + "\n");
  }

  private failActive(err: Error): void {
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
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString("utf8");
    if (this.buffer.length > this.maxLineBytes) {
      this.failActive(new ProtocolError("Worker NDJSON frame exceeded maxLineBytes."));
      return;
    }
    let nl = this.buffer.indexOf("\n");
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (line.length > 0) {
        this.handleLine(line);
      }
      nl = this.buffer.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    let msg: WorkerToHostMessage;
    try {
      msg = JSON.parse(line) as WorkerToHostMessage;
    } catch (err) {
      this.failActive(new ProtocolError(`Malformed NDJSON from worker: ${String(err)}`));
      return;
    }

    if (msg.type === "episode_result") {
      if (!this.activeBatch || msg.batch_id !== this.activeBatch.batchId) {
        this.failActive(
          new ProtocolError(`Unexpected episode_result for batch_id="${msg.batch_id}".`)
        );
        return;
      }
      if (!this.activeBatch.expectedIds.has(msg.request_id)) {
        this.failActive(
          new ProtocolError(`Unexpected/duplicate request_id="${msg.request_id}" in batch "${msg.batch_id}".`)
        );
        return;
      }
      this.activeBatch.expectedIds.delete(msg.request_id);
      this.activeBatch.queue.push(msg.result);
      this.activeBatch.waiter?.();
      this.activeBatch.waiter = null;
      return;
    }

    if (msg.type === "batch_done") {
      if (!this.activeBatch || msg.batch_id !== this.activeBatch.batchId) return;
      if (!msg.cancelled && this.activeBatch.expectedIds.size > 0) {
        this.activeBatch.error = new ProtocolError(
          `Worker sent batch_done with ${this.activeBatch.expectedIds.size} missing episode results.`
        );
      }
      this.activeBatch.done = true;
      this.activeBatch.waiter?.();
      this.activeBatch.waiter = null;
      return;
    }

    if (msg.type === "rng_test_result") {
      if (this.rngWaiter) {
        const w = this.rngWaiter;
        this.rngWaiter = null;
        w.resolve(msg.vectors);
      }
      return;
    }

    if (msg.type === "error") {
      this.failActive(new ProtocolError(`Worker protocol error: ${msg.message}`));
    }
  }

  async *execute(
    requests: readonly EpisodeRequest[],
    signal?: AbortSignal
  ): AsyncIterable<EpisodeExecutionResult> {
    if (requests.length === 0) return;
    if (this.activeBatch) {
      throw new ProtocolError("Concurrent execute() calls on the same worker are not supported.");
    }

    const batchId = `b-${++this.batchCounter}`;
    const expectedIds = new Set(requests.map((r) => r.request_id));
    this.activeBatch = {
      batchId,
      expectedIds,
      queue: [],
      waiter: null,
      done: false,
      error: null,
    };

    const onAbort = () => {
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
            reject(new ProtocolError(`Worker batch "${batchId}" timed out after ${this.batchTimeoutMs}ms.`));
          }, this.batchTimeoutMs);
          this.activeBatch!.waiter = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.activeBatch = null;
    }
  }

  async runRngSelfTest(seeds: readonly number[]): Promise<RngVectorResult[]> {
    return new Promise<RngVectorResult[]>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.rngWaiter = null;
        reject(new ProtocolError("Worker rng_test timed out."));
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

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.write(JSON.stringify({ type: "shutdown" } satisfies HostToWorkerMessage) + "\n");
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill("SIGKILL");
        resolve();
      }, 1500);
      if (this.child.exitCode !== null) {
        clearTimeout(timer);
        resolve();
        return;
      }
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    this.socket.destroy();
    this.server.close();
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
