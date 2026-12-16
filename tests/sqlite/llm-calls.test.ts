import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { LLM_CALL_RETENTION_DAYS, parseLlmUsageWindow } from '../../src/services/sqlite/llm-calls.js';
import { LlmUsageRoutes } from '../../src/services/worker/http/routes/LlmUsageRoutes.js';
import type { LlmCallRecord } from '../../src/services/worker/llm-call-ledger.js';

// llm_calls (v76) and GET /api/llm-usage, on an in-memory store.

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
// A fixed local-time noon, so hour and day buckets land the same in any zone.
const NOW = new Date(2026, 11, 16, 12, 30, 0).getTime();

function call(overrides: Partial<LlmCallRecord> = {}): LlmCallRecord {
  return {
    occurredAtEpoch: NOW - 10 * 60 * 1000,
    provider: 'openai-compatible',
    endpoint: 'primary',
    model: 'claude-sonnet-5-5-gmail',
    purpose: 'observation',
    outcome: 'ok',
    errorKind: null,
    httpStatus: 200,
    inputTokens: 1000,
    outputTokens: 100,
    cacheReadTokens: 800,
    latencyMs: 2000,
    ...overrides,
  };
}

describe('llm_calls', () => {
  let store: SessionStore;

  beforeEach(() => {
    store = new SessionStore(':memory:');
  });

  afterEach(() => {
    store.close();
  });

  it('is created by the migration chain and stamped v76', () => {
    const table = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'llm_calls'").get();
    expect(table).toBeTruthy();
    const index = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_llm_calls_occurred'").get();
    expect(index).toBeTruthy();
    expect(store.db.prepare('SELECT version FROM schema_versions WHERE version = 76').get()).toBeTruthy();
  });

  it('stores a row as given, null tokens included', () => {
    store.recordLlmCall(call({ inputTokens: null, outputTokens: null, cacheReadTokens: null, latencyMs: null }));
    const row = store.db.prepare('SELECT * FROM llm_calls').get() as Record<string, unknown>;
    expect(row).toMatchObject({
      provider: 'openai-compatible', endpoint: 'primary', model: 'claude-sonnet-5-5-gmail', purpose: 'observation',
      outcome: 'ok', error_kind: null, http_status: 200, input_tokens: null, output_tokens: null, cache_read_tokens: null, latency_ms: null,
    });
  });

  it('aggregates per model, purpose, endpoint and provider over the window', () => {
    store.recordLlmCall(call());
    store.recordLlmCall(call({ purpose: 'summary', inputTokens: 500, outputTokens: 50, cacheReadTokens: null, latencyMs: 1000 }));
    store.recordLlmCall(call({ endpoint: 'westep', model: 'claude-sonnet-5-5-westep', outcome: 'rate_limited', errorKind: 'rate_limit', httpStatus: 429, inputTokens: null, outputTokens: null, cacheReadTokens: null }));
    store.recordLlmCall(call({ purpose: 'work_view_refresh', outcome: 'unavailable', httpStatus: null, inputTokens: null, outputTokens: null, cacheReadTokens: null }));
    // outside the 1h window, inside 24h
    store.recordLlmCall(call({ occurredAtEpoch: NOW - 3 * HOUR, purpose: 'summary' }));

    const report = store.getLlmUsage('1h', NOW);
    expect(report.window).toBe('1h');
    expect(report.bucket).toBe('5m');
    expect(report.totals).toMatchObject({
      requests: 4, errors: 2, inputTokens: 1500, outputTokens: 150, cacheReadTokens: 800, requestsWithoutUsage: 2,
      errorsByOutcome: { rate_limited: 1, unavailable: 1 },
    });
    expect(report.totals.avgLatencyMs).toBe(1750);

    const byPurpose = Object.fromEntries(report.byPurpose.map(group => [group.key, group]));
    expect(byPurpose.observation).toMatchObject({ requests: 2, errors: 1, inputTokens: 1000 });
    expect(byPurpose.summary).toMatchObject({ requests: 1, errors: 0, inputTokens: 500 });
    expect(byPurpose.work_view_refresh).toMatchObject({ requests: 1, errors: 1, errorsByOutcome: { unavailable: 1 } });

    const byEndpoint = Object.fromEntries(report.byEndpoint.map(group => [group.key, group]));
    expect(byEndpoint.primary.requests).toBe(3);
    expect(byEndpoint.westep).toMatchObject({ requests: 1, errors: 1, errorsByOutcome: { rate_limited: 1 } });

    expect(report.byModel[0]).toMatchObject({ key: 'claude-sonnet-5-5-gmail', requests: 3 });
    expect(report.byProvider).toEqual([expect.objectContaining({ key: 'openai-compatible', requests: 4 })]);

    expect(store.getLlmUsage('24h', NOW).totals.requests).toBe(5);
  });

  it('returns a gap-filled series: 5-minute buckets for 1h, hours for 24h, days for 7d and 30d', () => {
    store.recordLlmCall(call({ occurredAtEpoch: NOW - 2 * HOUR }));
    store.recordLlmCall(call({ occurredAtEpoch: NOW - 2 * HOUR + 60_000 }));
    store.recordLlmCall(call({ occurredAtEpoch: NOW - 3 * DAY }));

    const hourly = store.getLlmUsage('24h', NOW);
    expect(hourly.bucket).toBe('hour');
    expect(hourly.series.length).toBe(25);
    const twoHoursAgo = new Date(NOW - 2 * HOUR);
    twoHoursAgo.setMinutes(0, 0, 0);
    const bucket = hourly.series.find(entry => entry.startEpochMs === twoHoursAgo.getTime());
    expect(bucket).toMatchObject({ requests: 2, inputTokens: 2000 });
    expect(hourly.series.reduce((sum, entry) => sum + entry.requests, 0)).toBe(2);

    const daily = store.getLlmUsage('7d', NOW);
    expect(daily.bucket).toBe('day');
    expect(daily.series.length).toBe(8);
    expect(daily.series.reduce((sum, entry) => sum + entry.requests, 0)).toBe(3);
    const threeDaysAgo = new Date(NOW - 3 * DAY);
    threeDaysAgo.setHours(0, 0, 0, 0);
    expect(daily.series.find(entry => entry.startEpochMs === threeDaysAgo.getTime())?.requests).toBe(1);

    expect(store.getLlmUsage('30d', NOW).series.length).toBe(31);
    expect(store.getLlmUsage('1h', NOW).series.length).toBe(13);
  });

  it('answers an empty ledger with zeros', () => {
    const report = store.getLlmUsage('24h', NOW);
    expect(report.totals).toMatchObject({ requests: 0, errors: 0, inputTokens: 0, avgLatencyMs: null });
    expect(report.byModel).toEqual([]);
    expect(report.series.every(entry => entry.requests === 0)).toBe(true);
  });

  it('prunes rows past retention in bounded batches and keeps the rest', () => {
    const cutoff = NOW - LLM_CALL_RETENTION_DAYS * DAY;
    store.recordLlmCall(call({ occurredAtEpoch: cutoff - DAY }));
    store.recordLlmCall(call({ occurredAtEpoch: cutoff - 1 }));
    store.recordLlmCall(call({ occurredAtEpoch: cutoff + DAY }));
    store.recordLlmCall(call());
    expect(store.pruneLlmCalls(NOW)).toBe(2);
    expect(store.pruneLlmCalls(NOW)).toBe(0);
    const left = store.db.prepare('SELECT COUNT(*) AS n FROM llm_calls').get() as { n: number };
    expect(left.n).toBe(2);
  });
});

describe('GET /api/llm-usage', () => {
  let store: SessionStore;

  beforeEach(() => {
    store = new SessionStore(':memory:');
  });

  afterEach(() => {
    store.close();
  });

  function get(query: Record<string, unknown>): { status: number; body: any } {
    let handler: ((req: any, res: any) => void) | undefined;
    const app = { get: mock((path: string, fn: any) => { if (path === '/api/llm-usage') handler = fn; }) };
    new LlmUsageRoutes({ getSessionStore: () => store } as any).setupRoutes(app as any);
    let status = 200;
    let body: unknown;
    const res: any = {
      status: (code: number) => { status = code; return res; },
      json: (payload: unknown) => { body = payload; return res; },
      headersSent: false,
    };
    handler!({ path: '/api/llm-usage', query } as any, res);
    return { status, body };
  }

  it('defaults to 24h and returns the report', () => {
    store.recordLlmCall(call({ occurredAtEpoch: Date.now() - 60_000 }));
    const { status, body } = get({});
    expect(status).toBe(200);
    expect(body).toMatchObject({ window: '24h', bucket: 'hour', totals: { requests: 1 } });
  });

  it('takes each documented window', () => {
    for (const window of ['1h', '24h', '7d', '30d']) {
      expect(get({ window }).body.window).toBe(window);
    }
  });

  it('refuses an unknown window', () => {
    const { status } = get({ window: '2y' });
    expect(status).toBe(400);
    expect(parseLlmUsageWindow('2y')).toBeNull();
  });
});
