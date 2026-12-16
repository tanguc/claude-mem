/**
 * Worker health metrics for GET /api/metrics: latency per operation, the
 * durable observer queue's depth over time, and process stats.
 *
 * Everything here is in memory and starts empty when the worker restarts,
 * except `llm.call`: that op is read from the llm_calls ledger table
 * (llm-call-ledger.ts), so it keeps its history across restarts and is never
 * recorded twice.
 *
 * Recording is synchronous, allocation-free once the rings exist, and never
 * throws into the caller. Percentiles are computed on read.
 */

import { logger } from '../../utils/logger.js';

export const LATENCY_OPS = [
  'search.semantic',
  'search.keyword_fallback',
  'chroma.query',
  'chroma.write',
  'hook.ingest',
  'llm.call',
] as const;
export type LatencyOp = typeof LATENCY_OPS[number];
/** The ops this module records itself; `llm.call` comes from the ledger. */
export type RecordedLatencyOp = Exclude<LatencyOp, 'llm.call'>;
const RECORDED_OPS: readonly RecordedLatencyOp[] = LATENCY_OPS.filter((op): op is RecordedLatencyOp => op !== 'llm.call');

export const METRICS_WINDOWS = ['1h', '24h'] as const;
export type MetricsWindow = typeof METRICS_WINDOWS[number];

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const WINDOW_MS: Record<MetricsWindow, number> = { '1h': HOUR_MS, '24h': 24 * HOUR_MS };
const FIVE_MINUTES_MS = 5 * MINUTE_MS;

/** Samples kept per op. A busy day can pass this; the oldest go first. */
export const LATENCY_RING_CAPACITY = 50_000;
export const QUEUE_SAMPLE_INTERVAL_MS = MINUTE_MS;
/** A day of one-minute queue samples, plus room for samples taken on request. */
export const QUEUE_RING_CAPACITY = 2_000;

export function metricsWindowMs(window: MetricsWindow): number {
  return WINDOW_MS[window];
}

export function parseMetricsWindow(value: unknown): MetricsWindow | null {
  if (value === undefined || value === null || value === '') return '1h';
  return (METRICS_WINDOWS as readonly string[]).includes(String(value)) ? value as MetricsWindow : null;
}

/** Fixed-size ring of (time, value, failed) samples in insertion order. */
export class SampleRing {
  private readonly at: Float64Array;
  private readonly values: Float64Array;
  private readonly failed: Uint8Array;
  private next = 0;
  private length = 0;

  constructor(readonly capacity: number) {
    this.at = new Float64Array(capacity);
    this.values = new Float64Array(capacity);
    this.failed = new Uint8Array(capacity);
  }

  get size(): number {
    return this.length;
  }

  push(at: number, value: number, failed = false): void {
    this.at[this.next] = at;
    this.values[this.next] = value;
    this.failed[this.next] = failed ? 1 : 0;
    this.next = (this.next + 1) % this.capacity;
    if (this.length < this.capacity) this.length++;
  }

  /** Oldest first, only samples taken in [since, until]. */
  forEachBetween(since: number, until: number, fn: (at: number, value: number, failed: boolean) => void): void {
    const start = (this.next - this.length + this.capacity) % this.capacity;
    for (let i = 0; i < this.length; i++) {
      const index = (start + i) % this.capacity;
      const at = this.at[index];
      if (at >= since && at <= until) fn(at, this.values[index], this.failed[index] === 1);
    }
  }
}

export interface LatencySummary {
  count: number;
  errors: number;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
}

/** Nearest-rank percentile of an ascending array, or null when it is empty. */
export function percentile(sortedAsc: ArrayLike<number>, p: number): number | null {
  if (sortedAsc.length === 0) return null;
  const rank = Math.max(1, Math.ceil((p / 100) * sortedAsc.length));
  return sortedAsc[Math.min(rank, sortedAsc.length) - 1];
}

/**
 * Percentiles cover every timed call, failed ones included: a call that timed
 * out is the slow call the owner wants to see. `errors` says how many failed.
 */
export function summarizeLatencies(durations: number[], errors: number): LatencySummary {
  const sorted = Float64Array.from(durations).sort();
  const round = (value: number | null) => value === null ? null : Math.round(value);
  return {
    count: durations.length,
    errors,
    p50Ms: round(percentile(sorted, 50)),
    p95Ms: round(percentile(sorted, 95)),
    maxMs: round(sorted.length ? sorted[sorted.length - 1] : null),
  };
}

/** One llm_calls row as /api/metrics reads it. */
export interface LlmCallSample {
  occurredAtEpochMs: number;
  ok: boolean;
  latencyMs: number | null;
}

export interface QueueSnapshot {
  /** Queued, not held, durable observer inputs (the drain log's `queued`). */
  queued: number;
  /** Inputs parked in held/ (the drain log's `heldTotal`). */
  held: number;
  oldestEnqueuedAtEpochMs: number | null;
}

export interface ChromaSnapshot {
  /** CLAUDE_MEM_CHROMA_MODE (`local` or `remote`), or `disabled` when Chroma is off. */
  mode: string;
  connected: boolean;
  pendingRows: number;
  consecutiveFailures: number;
  /** The latest failed connection attempt or lost transport, epoch ms. */
  lastConnectionFailureAt: number | null;
}

export interface MetricsReport {
  window: MetricsWindow;
  generatedAt: number;
  uptimeSec: number;
  process: { rssBytes: number; heapUsedBytes: number; cpuPercent: number | null };
  queue: { queued: number; held: number; oldestQueuedAgeSec: number | null };
  chroma: { mode: string; connected: boolean; pendingRows: number; consecutiveFailures: number; lastErrorAt: number | null };
  latency: Record<LatencyOp, LatencySummary>;
  series: Array<{ startEpochMs: number; queued: number | null; llmCalls: number; llmErrors: number; searchP95Ms: number | null }>;
}

export interface MetricsReportInput {
  window: MetricsWindow;
  nowMs: number;
  queue: QueueSnapshot;
  chroma: ChromaSnapshot;
  llmCalls: LlmCallSample[];
  uptimeSec?: number;
  memory?: { rss: number; heapUsed: number };
}

/** 5-minute buckets for 1h (epoch aligned), local-time hours for 24h, like /api/llm-usage. */
function bucketStart(window: MetricsWindow, epochMs: number): number {
  if (window === '1h') return Math.floor(epochMs / FIVE_MINUTES_MS) * FIVE_MINUTES_MS;
  const date = new Date(epochMs);
  date.setMinutes(0, 0, 0);
  return date.getTime();
}

function nextBucket(window: MetricsWindow, startMs: number): number {
  if (window === '1h') return startMs + FIVE_MINUTES_MS;
  const date = new Date(startMs);
  date.setHours(date.getHours() + 1);
  return date.getTime();
}

interface BucketAcc {
  queued: number | null;
  queuedAt: number;
  llmCalls: number;
  llmErrors: number;
  searchMs: number[];
}

export class WorkerMetrics {
  private readonly rings = new Map<RecordedLatencyOp, SampleRing>();
  private readonly lastFailureAt = new Map<RecordedLatencyOp, number>();
  private readonly queueRing: SampleRing;
  private cpuBaseline: { usage: NodeJS.CpuUsage; atMs: number } | null = null;
  private cpuPercent: number | null = null;
  private sampler: ReturnType<typeof setInterval> | null = null;

  constructor(
    latencyCapacity: number = LATENCY_RING_CAPACITY,
    queueCapacity: number = QUEUE_RING_CAPACITY,
    private readonly now: () => number = Date.now,
  ) {
    for (const op of RECORDED_OPS) this.rings.set(op, new SampleRing(latencyCapacity));
    this.queueRing = new SampleRing(queueCapacity);
    this.sampleCpu();
  }

  recordLatency(op: RecordedLatencyOp, durationMs: number, ok: boolean, atMs: number = this.now()): void {
    try {
      const ring = this.rings.get(op);
      if (!ring || !Number.isFinite(durationMs) || durationMs < 0) return;
      ring.push(atMs, durationMs, !ok);
      if (!ok) this.lastFailureAt.set(op, atMs);
    } catch {
      // metrics never break the caller
    }
  }

  recordQueueDepth(queued: number, atMs: number = this.now()): void {
    if (Number.isFinite(queued)) this.queueRing.push(atMs, queued);
  }

  /** Epoch ms of the latest recorded failure of any of `ops`, or null. */
  lastFailure(ops: RecordedLatencyOp[]): number | null {
    let latest: number | null = null;
    for (const op of ops) {
      const at = this.lastFailureAt.get(op);
      if (at !== undefined && (latest === null || at > latest)) latest = at;
    }
    return latest;
  }

  /**
   * CPU use since the previous sample, in percent of one core (can pass 100
   * on several cores). Needs a second of history; null before that.
   */
  sampleCpu(): number | null {
    try {
      const atMs = performance.now();
      if (!this.cpuBaseline) {
        this.cpuBaseline = { usage: process.cpuUsage(), atMs };
        return this.cpuPercent;
      }
      const elapsedMs = atMs - this.cpuBaseline.atMs;
      if (elapsedMs >= 1000) {
        const delta = process.cpuUsage(this.cpuBaseline.usage);
        this.cpuPercent = Math.round(((delta.user + delta.system) / 1000 / elapsedMs) * 1000) / 10;
        this.cpuBaseline = { usage: process.cpuUsage(), atMs };
      }
    } catch {
      // cpuUsage is not available everywhere; cpuPercent stays as it was
    }
    return this.cpuPercent;
  }

  /** Read the queue now and keep the depth as a series sample. */
  async sampleQueue(read: () => Promise<QueueSnapshot>): Promise<QueueSnapshot> {
    const snapshot = await read();
    this.recordQueueDepth(snapshot.queued);
    return snapshot;
  }

  /** Each minute: a queue-depth sample and a CPU reading. Unref'd; idempotent. */
  startSampler(read: () => Promise<QueueSnapshot>, intervalMs: number = QUEUE_SAMPLE_INTERVAL_MS): void {
    if (this.sampler) return;
    const tick = () => {
      this.sampleCpu();
      this.sampleQueue(read).catch(error => {
        logger.debug('WORKER', 'Metrics queue sample failed', {}, error instanceof Error ? error : new Error(String(error)));
      });
    };
    tick();
    this.sampler = setInterval(tick, intervalMs);
    this.sampler.unref?.();
  }

  stopSampler(): void {
    if (this.sampler) clearInterval(this.sampler);
    this.sampler = null;
  }

  summarize(op: RecordedLatencyOp, since: number, until: number): LatencySummary {
    const durations: number[] = [];
    let errors = 0;
    this.rings.get(op)?.forEachBetween(since, until, (_at, ms, failed) => {
      durations.push(ms);
      if (failed) errors++;
    });
    return summarizeLatencies(durations, errors);
  }

  report(input: MetricsReportInput): MetricsReport {
    const { window, nowMs } = input;
    const since = nowMs - WINDOW_MS[window];

    const latency = {} as Record<LatencyOp, LatencySummary>;
    for (const op of RECORDED_OPS) latency[op] = this.summarize(op, since, nowMs);

    const llmDurations: number[] = [];
    let llmCount = 0;
    let llmErrors = 0;
    for (const call of input.llmCalls) {
      if (call.occurredAtEpochMs < since || call.occurredAtEpochMs > nowMs) continue;
      llmCount++;
      if (!call.ok) llmErrors++;
      if (call.latencyMs !== null && Number.isFinite(call.latencyMs)) llmDurations.push(call.latencyMs);
    }
    const llmSummary = summarizeLatencies(llmDurations, llmErrors);
    // count is every ledger row; some rows (Claude SDK turns without timing) carry no latency
    latency['llm.call'] = { ...llmSummary, count: llmCount };

    const buckets = new Map<number, BucketAcc>();
    const bucketFor = (atMs: number): BucketAcc => {
      const start = bucketStart(window, atMs);
      let acc = buckets.get(start);
      if (!acc) buckets.set(start, acc = { queued: null, queuedAt: -Infinity, llmCalls: 0, llmErrors: 0, searchMs: [] });
      return acc;
    };
    this.queueRing.forEachBetween(since, nowMs, (at, queued) => {
      const acc = bucketFor(at);
      if (at >= acc.queuedAt) {
        acc.queued = queued;
        acc.queuedAt = at;
      }
    });
    for (const call of input.llmCalls) {
      if (call.occurredAtEpochMs < since || call.occurredAtEpochMs > nowMs) continue;
      const acc = bucketFor(call.occurredAtEpochMs);
      acc.llmCalls++;
      if (!call.ok) acc.llmErrors++;
    }
    // a search that fell back is timed twice (semantic, then keyword); both count toward the bucket p95
    for (const op of ['search.semantic', 'search.keyword_fallback'] as const) {
      this.rings.get(op)?.forEachBetween(since, nowMs, (at, ms) => { bucketFor(at).searchMs.push(ms); });
    }

    const series: MetricsReport['series'] = [];
    for (let start = bucketStart(window, since); start <= nowMs; start = nextBucket(window, start)) {
      const acc = buckets.get(start);
      series.push({
        startEpochMs: start,
        queued: acc?.queued ?? null,
        llmCalls: acc?.llmCalls ?? 0,
        llmErrors: acc?.llmErrors ?? 0,
        searchP95Ms: acc && acc.searchMs.length ? summarizeLatencies(acc.searchMs, 0).p95Ms : null,
      });
    }

    const memory = input.memory ?? process.memoryUsage();
    const failures = [input.chroma.lastConnectionFailureAt, this.lastFailure(['chroma.query', 'chroma.write'])]
      .filter((at): at is number => at !== null && at > 0);
    const oldest = input.queue.oldestEnqueuedAtEpochMs;

    return {
      window,
      generatedAt: nowMs,
      uptimeSec: Math.round(input.uptimeSec ?? process.uptime()),
      process: { rssBytes: memory.rss, heapUsedBytes: memory.heapUsed, cpuPercent: this.sampleCpu() },
      queue: {
        queued: input.queue.queued,
        held: input.queue.held,
        oldestQueuedAgeSec: oldest === null ? null : Math.max(0, Math.round((nowMs - oldest) / 1000)),
      },
      chroma: {
        mode: input.chroma.mode,
        connected: input.chroma.connected,
        pendingRows: input.chroma.pendingRows,
        consecutiveFailures: input.chroma.consecutiveFailures,
        lastErrorAt: failures.length ? Math.max(...failures) : null,
      },
      latency: Object.fromEntries(LATENCY_OPS.map(op => [op, latency[op]])) as Record<LatencyOp, LatencySummary>,
      series,
    };
  }
}

/** The worker's one instance. */
export const workerMetrics = new WorkerMetrics();

export function recordLatency(op: RecordedLatencyOp, durationMs: number, ok: boolean): void {
  workerMetrics.recordLatency(op, durationMs, ok);
}

/** Time `fn` as `op`: a rejection counts as an error and is rethrown unchanged. */
export async function timeLatency<T>(
  op: RecordedLatencyOp | null,
  fn: () => Promise<T>,
  isAnswer?: (error: unknown) => boolean,
): Promise<T> {
  if (!op) return fn();
  const startedAt = performance.now();
  try {
    const value = await fn();
    recordLatency(op, performance.now() - startedAt, true);
    return value;
  } catch (error) {
    // `isAnswer`: a rejection the caller expects and handles, timed as a served call
    recordLatency(op, performance.now() - startedAt, isAnswer?.(error) === true);
    throw error;
  }
}

/**
 * chroma_add_documents refusing ids that already exist: ChromaSync reconciles
 * those with an update (hundreds a day during resyncs), so it is an answer,
 * not a failed write.
 */
export function isChromaDuplicateIdRefusal(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('already exist');
}

/**
 * Wrap an HTTP handler so its run is timed as `op`. Stops when the handler has
 * answered; a throw or a 4xx/5xx status counts as an error.
 */
export function timedHandler<Req, Res extends { statusCode?: number }>(
  op: RecordedLatencyOp,
  handler: (req: Req, res: Res) => Promise<void>,
): (req: Req, res: Res) => Promise<void> {
  return async (req, res) => {
    const startedAt = performance.now();
    let ok = false;
    try {
      await handler(req, res);
      ok = !(typeof res.statusCode === 'number' && res.statusCode >= 400);
    } finally {
      recordLatency(op, performance.now() - startedAt, ok);
    }
  };
}

/**
 * The op a chroma-mcp tool call is timed as: document queries are
 * `chroma.query`, every mutation tool is `chroma.write`; other reads
 * (get_documents, counts, listings) are not timed.
 */
export function chromaLatencyOp(toolName: string, isMutation: boolean): RecordedLatencyOp | null {
  if (isMutation) return 'chroma.write';
  return toolName === 'chroma_query_documents' ? 'chroma.query' : null;
}
