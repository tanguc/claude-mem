import type { Worker } from 'node:worker_threads';
import { createWorkViewReadWorker } from './WorkViewReadWorkerClient.js';

/** One request-groups.mjs command that only reads, answered with the JSON it prints. */
export interface RefreshReadRequest { id: number; argv: string[]; ledgerDir: string; localDeviceId: string; now: number }
export type RefreshReadResponse = { id: number } & ({ ok: true; result: unknown } | { ok: false; name: string; message: string });
export type RefreshRead = (argv: string[], context: { now: number; localDeviceId: string }) => Promise<any>;

/** The reads took minutes on a 3 GB database with a cold disk cache, so only a hung thread gets this far. */
const READ_TIMEOUT_MS = 10 * 60_000;
/** A refresh comes every ten minutes: don't keep a thread in memory in between. */
const IDLE_MS = 60_000;

interface Pending { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }

/**
 * The My Work refresh's database reads, on their own thread. They ran on the worker's event loop, and
 * on 2026-12-27 one refresh kept /api/health silent for over five minutes: hooks then killed the worker
 * as wedged, and its restart began with the same refresh.
 */
export class RefreshReader {
  private worker: Worker | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly source: { databasePath: string; ledgerDir: string },
    private readonly options: { timeoutMs?: number; idleMs?: number; createWorker?: () => Worker } = {},
  ) {}

  readonly read: RefreshRead = (argv, { now, localDeviceId }) => new Promise((resolve, reject) => {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    const worker = this.worker ??= this.open();
    const id = ++this.nextId;
    const timer = setTimeout(() => this.fail(worker, new Error(`My Work read "${argv[0]}" got no answer`)), this.options.timeoutMs ?? READ_TIMEOUT_MS);
    timer.unref?.();
    this.pending.set(id, { resolve, reject, timer });
    worker.ref();
    worker.postMessage({ id, argv, now, localDeviceId, ledgerDir: this.source.ledgerDir } satisfies RefreshReadRequest);
  });

  private open(): Worker {
    const worker = this.options.createWorker?.()
      ?? createWorkViewReadWorker({ kind: 'my-work-refresh', databasePath: this.source.databasePath });
    worker.on('message', (response: RefreshReadResponse) => {
      const pending = this.pending.get(response.id);
      if (!pending) return;
      this.pending.delete(response.id);
      clearTimeout(pending.timer);
      if (response.ok) pending.resolve(response.result);
      // The refresh re-asks the model on a TypeError, so the class has to survive the thread.
      else pending.reject(response.name === 'TypeError' ? new TypeError(response.message) : Object.assign(new Error(response.message), { name: response.name }));
      if (!this.pending.size) this.rest(worker);
    });
    worker.on('error', error => this.fail(worker, error instanceof Error ? error : new Error(String(error))));
    worker.on('exit', code => this.fail(worker, new Error(`My Work reader exited with code ${code}`)));
    return worker;
  }

  private rest(worker: Worker): void {
    worker.unref();
    this.idleTimer = setTimeout(() => this.fail(worker, new Error('My Work reader closed')), this.options.idleMs ?? IDLE_MS);
    this.idleTimer.unref?.();
  }

  /** Drops the thread and fails what it had not answered; the next read opens another. */
  private fail(worker: Worker, error: Error): void {
    if (this.worker !== worker) return;
    this.worker = null;
    const pending = [...this.pending.values()];
    this.pending.clear();
    for (const entry of pending) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    worker.unref();
    void Promise.resolve(worker.terminate()).catch(() => {});
  }
}
