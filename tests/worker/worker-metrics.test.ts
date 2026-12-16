import { afterEach, describe, expect, it, mock } from 'bun:test';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { MetricsRoutes, type MetricsRouteDeps } from '../../src/services/worker/http/routes/MetricsRoutes.js';
import {
  LATENCY_OPS, SampleRing, WorkerMetrics, chromaLatencyOp, parseMetricsWindow, percentile,
  timeLatency, timedHandler, workerMetrics, isChromaDuplicateIdRefusal,
  type ChromaSnapshot, type LlmCallSample, type QueueSnapshot,
} from '../../src/services/worker/worker-metrics.js';
import type { LlmCallRecord } from '../../src/services/worker/llm-call-ledger.js';

// GET /api/metrics and the in-memory metrics behind it. No live DB: the ledger
// part runs on an in-memory SessionStore.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// a fixed local-time half hour, so hour buckets land the same in any zone
const NOW = new Date(2026, 11, 16, 12, 30, 0).getTime();

const EMPTY_QUEUE: QueueSnapshot = { queued: 0, held: 0, oldestEnqueuedAtEpochMs: null };
const CHROMA: ChromaSnapshot = { mode: 'remote', connected: true, pendingRows: 0, consecutiveFailures: 0, lastConnectionFailureAt: null };

function metricsAt(now = NOW, capacity?: number): WorkerMetrics {
  return new WorkerMetrics(capacity, undefined, () => now);
}

function report(metrics: WorkerMetrics, overrides: Partial<Parameters<WorkerMetrics['report']>[0]> = {}) {
  return metrics.report({
    window: '1h', nowMs: NOW, queue: EMPTY_QUEUE, chroma: CHROMA, llmCalls: [],
    uptimeSec: 100, memory: { rss: 1000, heapUsed: 500 },
    ...overrides,
  });
}

describe('SampleRing', () => {
  it('keeps at most its capacity and drops the oldest first', () => {
    const ring = new SampleRing(3);
    for (let i = 1; i <= 5; i++) ring.push(i, i * 10);
    expect(ring.size).toBe(3);
    const seen: number[] = [];
    ring.forEachBetween(0, Infinity, (_at, value) => seen.push(value));
    expect(seen).toEqual([30, 40, 50]);
  });

  it('filters by time', () => {
    const ring = new SampleRing(10);
    for (let i = 1; i <= 5; i++) ring.push(i, i);
    const seen: number[] = [];
    ring.forEachBetween(2, 4, (at) => seen.push(at));
    expect(seen).toEqual([2, 3, 4]);
  });
});

describe('percentile', () => {
  it('uses the nearest rank', () => {
    const values = Float64Array.from({ length: 100 }, (_v, i) => i + 1);
    expect(percentile(values, 50)).toBe(50);
    expect(percentile(values, 95)).toBe(95);
    expect(percentile(Float64Array.of(7), 95)).toBe(7);
    expect(percentile(new Float64Array(0), 50)).toBeNull();
  });
});

describe('parseMetricsWindow', () => {
  it('defaults to 1h and takes only 1h and 24h', () => {
    expect(parseMetricsWindow(undefined)).toBe('1h');
    expect(parseMetricsWindow('')).toBe('1h');
    expect(parseMetricsWindow('24h')).toBe('24h');
    expect(parseMetricsWindow('7d')).toBeNull();
    expect(parseMetricsWindow(['1h', '24h'])).toBeNull();
  });
});

describe('WorkerMetrics.report', () => {
  it('always has the six latency ops, empty ones with nulls', () => {
    const body = report(metricsAt());
    expect(Object.keys(body.latency)).toEqual([...LATENCY_OPS]);
    for (const op of LATENCY_OPS) {
      expect(body.latency[op]).toEqual({ count: 0, errors: 0, p50Ms: null, p95Ms: null, maxMs: null });
    }
    expect(body).toMatchObject({
      window: '1h', generatedAt: NOW, uptimeSec: 100,
      process: { rssBytes: 1000, heapUsedBytes: 500 },
      queue: { queued: 0, held: 0, oldestQueuedAgeSec: null },
      chroma: { mode: 'remote', connected: true, pendingRows: 0, consecutiveFailures: 0, lastErrorAt: null },
    });
    expect(body.process.cpuPercent === null || typeof body.process.cpuPercent === 'number').toBe(true);
  });

  it('computes percentiles and counts errors per op', () => {
    const metrics = metricsAt();
    for (let ms = 1; ms <= 100; ms++) metrics.recordLatency('search.semantic', ms, ms % 10 !== 0, NOW - MINUTE);
    const semantic = report(metrics).latency['search.semantic'];
    expect(semantic).toEqual({ count: 100, errors: 10, p50Ms: 50, p95Ms: 95, maxMs: 100 });
    expect(report(metrics).latency['chroma.query'].count).toBe(0);
  });

  it('ignores invalid durations and unknown ops without throwing', () => {
    const metrics = metricsAt();
    metrics.recordLatency('hook.ingest', Number.NaN, true);
    metrics.recordLatency('hook.ingest', -5, true);
    expect(() => metrics.recordLatency('nope' as any, 5, true)).not.toThrow();
    expect(report(metrics).latency['hook.ingest'].count).toBe(0);
  });

  it('keeps only the window: 1h drops what 24h still shows', () => {
    const metrics = metricsAt();
    metrics.recordLatency('chroma.write', 40, true, NOW - 2 * HOUR);
    metrics.recordLatency('chroma.write', 20, true, NOW - 10 * MINUTE);
    expect(report(metrics).latency['chroma.write'].count).toBe(1);
    expect(report(metrics, { window: '24h' }).latency['chroma.write']).toMatchObject({ count: 2, maxMs: 40 });
  });

  it('drops the oldest samples once an op is at capacity', () => {
    const metrics = metricsAt(NOW, 4);
    for (let i = 0; i < 10; i++) metrics.recordLatency('hook.ingest', i, true, NOW - (10 - i) * 1000);
    expect(report(metrics).latency['hook.ingest']).toMatchObject({ count: 4, p50Ms: 7, maxMs: 9 });
  });

  it('builds 5-minute buckets for 1h, oldest first, without gaps', () => {
    const series = report(metricsAt()).series;
    expect(series.length).toBe(13);
    expect(series[0].startEpochMs).toBe(NOW - HOUR);
    for (let i = 1; i < series.length; i++) expect(series[i].startEpochMs - series[i - 1].startEpochMs).toBe(5 * MINUTE);
    expect(series.at(-1)!.startEpochMs).toBe(NOW);
    expect(series[0]).toEqual({ startEpochMs: NOW - HOUR, queued: null, llmCalls: 0, llmErrors: 0, searchP95Ms: null });
  });

  it('builds hourly buckets for 24h', () => {
    const series = report(metricsAt(), { window: '24h' }).series;
    expect(series.length).toBe(25);
    expect(series[0].startEpochMs).toBe(new Date(2026, 11, 15, 12, 0, 0).getTime());
    expect(series.at(-1)!.startEpochMs).toBe(new Date(2026, 11, 16, 12, 0, 0).getTime());
  });

  it('puts the last queue sample, llm calls and search p95 in their bucket', () => {
    const metrics = metricsAt();
    const bucket = NOW - 10 * MINUTE; // 12:20
    metrics.recordQueueDepth(98, bucket + 1000);
    metrics.recordQueueDepth(105, bucket + 2000);
    metrics.recordLatency('search.semantic', 400, true, bucket + 3000);
    metrics.recordLatency('search.keyword_fallback', 30, true, bucket + 4000);
    const llmCalls: LlmCallSample[] = [
      { occurredAtEpochMs: bucket + 5000, ok: true, latencyMs: 2000 },
      { occurredAtEpochMs: bucket + 6000, ok: false, latencyMs: null },
    ];
    const series = report(metrics, { llmCalls }).series;
    const hit = series.find(entry => entry.startEpochMs === bucket)!;
    expect(hit).toEqual({ startEpochMs: bucket, queued: 105, llmCalls: 2, llmErrors: 1, searchP95Ms: 400 });
    expect(series.filter(entry => entry.queued !== null).length).toBe(1);
  });

  it('reads llm.call from ledger samples: every row counts, latency only where known', () => {
    const llmCalls: LlmCallSample[] = [
      { occurredAtEpochMs: NOW - MINUTE, ok: true, latencyMs: 1000 },
      { occurredAtEpochMs: NOW - MINUTE, ok: true, latencyMs: 3000 },
      { occurredAtEpochMs: NOW - MINUTE, ok: false, latencyMs: null },
      { occurredAtEpochMs: NOW - 3 * HOUR, ok: true, latencyMs: 9000 },
    ];
    expect(report(metricsAt(), { llmCalls }).latency['llm.call']).toEqual({ count: 3, errors: 1, p50Ms: 1000, p95Ms: 3000, maxMs: 3000 });
  });

  it('reports the queue age and the latest chroma error', () => {
    const metrics = metricsAt();
    metrics.recordLatency('chroma.query', 60_000, false, NOW - 5 * MINUTE);
    const body = report(metrics, {
      queue: { queued: 105, held: 64, oldestEnqueuedAtEpochMs: NOW - 840_000 },
      chroma: { ...CHROMA, connected: false, consecutiveFailures: 2, lastConnectionFailureAt: NOW - 20 * MINUTE },
    });
    expect(body.queue).toEqual({ queued: 105, held: 64, oldestQueuedAgeSec: 840 });
    expect(body.chroma).toMatchObject({ connected: false, consecutiveFailures: 2, lastErrorAt: NOW - 5 * MINUTE });
  });
});

describe('timing helpers', () => {
  afterEach(() => {
    workerMetrics.stopSampler();
  });

  function count(op: 'chroma.query' | 'hook.ingest', errors = false): number {
    const latency = workerMetrics.summarize(op, 0, Date.now() + 1000);
    return errors ? latency.errors : latency.count;
  }

  it('timeLatency records a success, and a rejection as an error it rethrows', async () => {
    const before = count('chroma.query');
    const errorsBefore = count('chroma.query', true);
    expect(await timeLatency('chroma.query', async () => 7)).toBe(7);
    await expect(timeLatency('chroma.query', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(count('chroma.query')).toBe(before + 2);
    expect(count('chroma.query', true)).toBe(errorsBefore + 1);
  });

  it('timeLatency counts a duplicate-id refusal as an answered write, still rethrown', async () => {
    const before = count('chroma.write');
    const errorsBefore = count('chroma.write', true);
    const duplicate = new Error('Expected IDs to be unique, IDs already exist in collection');
    await expect(timeLatency('chroma.write', async () => { throw duplicate; }, isChromaDuplicateIdRefusal)).rejects.toBe(duplicate);
    await expect(timeLatency('chroma.write', async () => { throw new Error('connection closed'); }, isChromaDuplicateIdRefusal)).rejects.toThrow('connection closed');
    expect(count('chroma.write')).toBe(before + 2);
    expect(count('chroma.write', true)).toBe(errorsBefore + 1);
  });

  it('timeLatency with no op only runs the call', async () => {
    const before = count('chroma.query');
    expect(await timeLatency(null, async () => 'x')).toBe('x');
    expect(count('chroma.query')).toBe(before);
  });

  it('timedHandler counts 4xx/5xx and throws as errors', async () => {
    const before = count('hook.ingest');
    const errorsBefore = count('hook.ingest', true);
    await timedHandler('hook.ingest', async (_req: unknown, res: { statusCode?: number }) => { res.statusCode = 200; })({}, {});
    await timedHandler('hook.ingest', async (_req: unknown, res: { statusCode?: number }) => { res.statusCode = 500; })({}, {});
    await expect(timedHandler('hook.ingest', async () => { throw new Error('bad'); })({}, {})).rejects.toThrow('bad');
    expect(count('hook.ingest')).toBe(before + 3);
    expect(count('hook.ingest', true)).toBe(errorsBefore + 2);
  });

  it('maps chroma tools to ops', () => {
    expect(chromaLatencyOp('chroma_query_documents', false)).toBe('chroma.query');
    expect(chromaLatencyOp('chroma_add_documents', true)).toBe('chroma.write');
    expect(chromaLatencyOp('chroma_get_documents', false)).toBeNull();
  });
});

describe('GET /api/metrics', () => {
  function get(query: Record<string, unknown>, deps: Partial<MetricsRouteDeps> = {}): Promise<{ status: number; body: any }> {
    let handler: ((req: any, res: any) => void) | undefined;
    const app = { get: mock((path: string, fn: any) => { if (path === '/api/metrics') handler = fn; }) };
    new MetricsRoutes({
      llmCalls: () => [],
      queue: async () => ({ queued: 3, held: 1, oldestEnqueuedAtEpochMs: NOW - 60_000 }),
      chroma: () => CHROMA,
      metrics: metricsAt(),
      now: () => NOW,
      ...deps,
    }).setupRoutes(app as any);
    return new Promise(resolve => {
      let status = 200;
      const res: any = {
        status: (code: number) => { status = code; return res; },
        json: (payload: unknown) => { resolve({ status, body: payload }); return res; },
        headersSent: false,
      };
      handler!({ path: '/api/metrics', query } as any, res);
    });
  }

  it('defaults to 1h and answers the full shape', async () => {
    const { status, body } = await get({});
    expect(status).toBe(200);
    expect(Object.keys(body)).toEqual(['window', 'generatedAt', 'uptimeSec', 'process', 'queue', 'chroma', 'latency', 'series']);
    expect(body).toMatchObject({ window: '1h', generatedAt: NOW, queue: { queued: 3, held: 1, oldestQueuedAgeSec: 60 } });
    expect(Object.keys(body.latency)).toEqual([...LATENCY_OPS]);
    expect(body.series.length).toBe(13);
    expect(body.series.at(-1).queued).toBe(3);
  });

  it('takes 24h', async () => {
    expect((await get({ window: '24h' })).body.window).toBe('24h');
  });

  it('refuses any other window', async () => {
    for (const window of ['7d', '2h', 'abc']) {
      expect((await get({ window })).status).toBe(400);
    }
  });

  it('still answers when the ledger cannot be read', async () => {
    const { status, body } = await get({}, { llmCalls: () => { throw new Error('Database not initialized'); } });
    expect(status).toBe(200);
    expect(body.latency['llm.call'].count).toBe(0);
  });

  it('reads llm.call from the llm_calls table', async () => {
    const store = new SessionStore(':memory:');
    try {
      const row = (overrides: Partial<LlmCallRecord>): LlmCallRecord => ({
        occurredAtEpoch: NOW - 10 * MINUTE, provider: 'openai-compatible', endpoint: 'primary', model: 'm',
        purpose: 'observation', outcome: 'ok', errorKind: null, httpStatus: 200,
        inputTokens: 10, outputTokens: 1, cacheReadTokens: 0, latencyMs: 1500, ...overrides,
      });
      store.recordLlmCall(row({}));
      store.recordLlmCall(row({ outcome: 'rate_limited', httpStatus: 429, latencyMs: 300 }));
      store.recordLlmCall(row({ occurredAtEpoch: NOW - 5 * HOUR }));
      const { body } = await get({}, { llmCalls: (since, until) => store.getLlmCallSamples(since, until) });
      expect(body.latency['llm.call']).toEqual({ count: 2, errors: 1, p50Ms: 300, p95Ms: 1500, maxMs: 1500 });
      expect(body.series.reduce((total: number, entry: any) => total + entry.llmCalls, 0)).toBe(2);
    } finally {
      store.close();
    }
  });
});
