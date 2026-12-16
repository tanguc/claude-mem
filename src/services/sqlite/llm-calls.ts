import type { Database, Statement } from 'bun:sqlite';
import type { LlmCallRecord } from '../worker/llm-call-ledger.js';
import type { LlmCallSample } from '../worker/worker-metrics.js';

/**
 * llm_calls (v76): the LLM call ledger, one metadata row per outbound LLM
 * request claude-mem made itself (src/services/worker/llm-call-ledger.ts).
 * No prompt, answer, key or URL is stored. Local only: not synced, and pruned
 * after LLM_CALL_RETENTION_DAYS.
 */
export function createLlmCallsSchema(db: Database): void {
  db.run(`
    CREATE TABLE IF NOT EXISTS llm_calls (
      id INTEGER PRIMARY KEY,
      occurred_at_epoch INTEGER NOT NULL,
      provider TEXT NOT NULL,
      endpoint TEXT NOT NULL,
      model TEXT,
      purpose TEXT NOT NULL,
      outcome TEXT NOT NULL,
      error_kind TEXT,
      http_status INTEGER,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cache_read_tokens INTEGER,
      latency_ms INTEGER
    )
  `);
  db.run('CREATE INDEX IF NOT EXISTS idx_llm_calls_occurred ON llm_calls(occurred_at_epoch)');
}

export const LLM_CALL_RETENTION_DAYS = 90;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Rows one prune deletes at most, so a long-idle install never holds the write lock for long. */
export const LLM_CALL_PRUNE_BATCH = 5000;

export const INSERT_LLM_CALL_SQL = `
  INSERT INTO llm_calls
  (occurred_at_epoch, provider, endpoint, model, purpose, outcome, error_kind, http_status, input_tokens, output_tokens, cache_read_tokens, latency_ms)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

export function insertLlmCall(statement: Statement, record: LlmCallRecord): void {
  statement.run(
    Math.round(record.occurredAtEpoch),
    record.provider,
    record.endpoint,
    record.model,
    record.purpose,
    record.outcome,
    record.errorKind,
    record.httpStatus,
    record.inputTokens,
    record.outputTokens,
    record.cacheReadTokens,
    record.latencyMs === null ? null : Math.round(record.latencyMs),
  );
}

/** Delete up to one batch of rows older than the retention window. Returns how many went. */
export function pruneLlmCalls(
  db: Database,
  nowMs: number = Date.now(),
  retentionDays: number = LLM_CALL_RETENTION_DAYS,
  batch: number = LLM_CALL_PRUNE_BATCH,
): number {
  const cutoff = nowMs - retentionDays * DAY_MS;
  const result = db.prepare(`
    DELETE FROM llm_calls WHERE id IN (
      SELECT id FROM llm_calls WHERE occurred_at_epoch < ? ORDER BY occurred_at_epoch LIMIT ?
    )
  `).run(cutoff, batch);
  return result.changes;
}

// GET /api/llm-usage aggregation

export const LLM_USAGE_WINDOWS = ['1h', '24h', '7d', '30d'] as const;
export type LlmUsageWindow = typeof LLM_USAGE_WINDOWS[number];
export type LlmUsageBucketUnit = '5m' | 'hour' | 'day';

const WINDOW_MS: Record<LlmUsageWindow, number> = {
  '1h': 60 * 60 * 1000,
  '24h': DAY_MS,
  '7d': 7 * DAY_MS,
  '30d': 30 * DAY_MS,
};
const WINDOW_BUCKET: Record<LlmUsageWindow, LlmUsageBucketUnit> = {
  '1h': '5m',
  '24h': 'hour',
  '7d': 'day',
  '30d': 'day',
};

export interface LlmUsageCounts {
  requests: number;
  /** Requests whose outcome is not `ok`. */
  errors: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** Requests that reported no usage at all (their tokens are not in the sums above). */
  requestsWithoutUsage: number;
  /** Mean latency over requests with a known latency, or null. */
  avgLatencyMs: number | null;
}

export interface LlmUsageGroup extends LlmUsageCounts {
  key: string;
  /** Error count by outcome (rate_limited, quota_exhausted, auth, unavailable, aborted, other). */
  errorsByOutcome: Record<string, number>;
}

export interface LlmUsageBucket {
  /** Bucket start, epoch milliseconds (local time for hour and day buckets). */
  startEpochMs: number;
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

export interface LlmUsageReport {
  window: LlmUsageWindow;
  sinceEpochMs: number;
  untilEpochMs: number;
  bucket: LlmUsageBucketUnit;
  totals: LlmUsageCounts & { errorsByOutcome: Record<string, number> };
  byModel: LlmUsageGroup[];
  byPurpose: LlmUsageGroup[];
  /** `primary`, or the CLAUDE_MEM_OBSERVER_FALLBACKS entry name. */
  byEndpoint: LlmUsageGroup[];
  byProvider: LlmUsageGroup[];
  series: LlmUsageBucket[];
}

export function parseLlmUsageWindow(value: unknown): LlmUsageWindow | null {
  if (value === undefined || value === null || value === '') return '24h';
  return (LLM_USAGE_WINDOWS as readonly string[]).includes(String(value)) ? value as LlmUsageWindow : null;
}

interface AggregateRow {
  provider: string;
  endpoint: string;
  model: string | null;
  purpose: string;
  outcome: string;
  bucket_key: number;
  requests: number;
  input_tokens: number | null;
  output_tokens: number | null;
  cache_read_tokens: number | null;
  without_usage: number;
  latency_sum: number | null;
  latency_count: number;
}

/**
 * SQL for the time slice a row falls in: 5 minutes for the 1h window, else the
 * epoch hour. Day buckets are folded from hours here (bucketStart), in the
 * worker's local time: SQLite's 'localtime' reads the C library zone, which
 * need not match the process's (TZ set in the environment, bun test's UTC).
 */
function sliceKeySql(unit: LlmUsageBucketUnit): string {
  return unit === '5m' ? 'occurred_at_epoch / 300000' : 'occurred_at_epoch / 3600000';
}

function sliceStartOfKey(unit: LlmUsageBucketUnit, key: number): number {
  return unit === '5m' ? key * 300000 : key * 3600000;
}

function bucketStart(unit: LlmUsageBucketUnit, epochMs: number): number {
  if (unit === '5m') return Math.floor(epochMs / 300000) * 300000;
  const date = new Date(epochMs);
  if (unit === 'hour') date.setMinutes(0, 0, 0);
  else date.setHours(0, 0, 0, 0);
  return date.getTime();
}

function nextBucket(unit: LlmUsageBucketUnit, startMs: number): number {
  if (unit === '5m') return startMs + 300000;
  const date = new Date(startMs);
  if (unit === 'hour') date.setHours(date.getHours() + 1);
  else date.setDate(date.getDate() + 1);
  return date.getTime();
}

interface Accumulator {
  requests: number;
  errors: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  requestsWithoutUsage: number;
  latencySum: number;
  latencyCount: number;
  errorsByOutcome: Record<string, number>;
}

function emptyAccumulator(): Accumulator {
  return { requests: 0, errors: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, requestsWithoutUsage: 0, latencySum: 0, latencyCount: 0, errorsByOutcome: {} };
}

function addRow(acc: Accumulator, row: AggregateRow): void {
  acc.requests += row.requests;
  acc.inputTokens += row.input_tokens ?? 0;
  acc.outputTokens += row.output_tokens ?? 0;
  acc.cacheReadTokens += row.cache_read_tokens ?? 0;
  acc.requestsWithoutUsage += row.without_usage;
  acc.latencySum += row.latency_sum ?? 0;
  acc.latencyCount += row.latency_count;
  if (row.outcome !== 'ok') {
    acc.errors += row.requests;
    acc.errorsByOutcome[row.outcome] = (acc.errorsByOutcome[row.outcome] ?? 0) + row.requests;
  }
}

function counts(acc: Accumulator): LlmUsageCounts & { errorsByOutcome: Record<string, number> } {
  return {
    requests: acc.requests,
    errors: acc.errors,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    cacheReadTokens: acc.cacheReadTokens,
    requestsWithoutUsage: acc.requestsWithoutUsage,
    avgLatencyMs: acc.latencyCount ? Math.round(acc.latencySum / acc.latencyCount) : null,
    errorsByOutcome: acc.errorsByOutcome,
  };
}

function groups(map: Map<string, Accumulator>): LlmUsageGroup[] {
  return [...map.entries()]
    .map(([key, acc]) => ({ key, ...counts(acc) }))
    .sort((a, b) => b.requests - a.requests || a.key.localeCompare(b.key));
}

/**
 * Totals per model, purpose, endpoint and provider over the window, plus a
 * gap-filled time series. One indexed range scan, grouped in SQL; the small
 * grouped result is folded here.
 */
export function summarizeLlmCalls(db: Database, window: LlmUsageWindow, nowMs: number = Date.now()): LlmUsageReport {
  const unit = WINDOW_BUCKET[window];
  const since = nowMs - WINDOW_MS[window];
  const rows = db.prepare(`
    SELECT provider, endpoint, model, purpose, outcome,
      ${sliceKeySql(unit)} AS bucket_key,
      COUNT(*) AS requests,
      SUM(input_tokens) AS input_tokens,
      SUM(output_tokens) AS output_tokens,
      SUM(cache_read_tokens) AS cache_read_tokens,
      SUM(CASE WHEN input_tokens IS NULL AND output_tokens IS NULL THEN 1 ELSE 0 END) AS without_usage,
      SUM(latency_ms) AS latency_sum,
      COUNT(latency_ms) AS latency_count
    FROM llm_calls
    WHERE occurred_at_epoch >= ? AND occurred_at_epoch <= ?
    GROUP BY provider, endpoint, model, purpose, outcome, bucket_key
  `).all(since, nowMs) as AggregateRow[];

  const total = emptyAccumulator();
  const byModel = new Map<string, Accumulator>();
  const byPurpose = new Map<string, Accumulator>();
  const byEndpoint = new Map<string, Accumulator>();
  const byProvider = new Map<string, Accumulator>();
  const byBucket = new Map<number, Accumulator>();
  const into = (map: Map<string, Accumulator>, key: string, row: AggregateRow) => {
    let acc = map.get(key);
    if (!acc) map.set(key, acc = emptyAccumulator());
    addRow(acc, row);
  };

  for (const row of rows) {
    addRow(total, row);
    into(byModel, row.model ?? 'unknown', row);
    into(byPurpose, row.purpose, row);
    into(byEndpoint, row.endpoint, row);
    into(byProvider, row.provider, row);
    const start = bucketStart(unit, sliceStartOfKey(unit, Number(row.bucket_key)));
    let acc = byBucket.get(start);
    if (!acc) byBucket.set(start, acc = emptyAccumulator());
    addRow(acc, row);
  }

  const series: LlmUsageBucket[] = [];
  for (let start = bucketStart(unit, since); start <= nowMs; start = nextBucket(unit, start)) {
    const acc = byBucket.get(start) ?? emptyAccumulator();
    series.push({
      startEpochMs: start,
      requests: acc.requests,
      errors: acc.errors,
      inputTokens: acc.inputTokens,
      outputTokens: acc.outputTokens,
      cacheReadTokens: acc.cacheReadTokens,
    });
  }

  return {
    window,
    sinceEpochMs: since,
    untilEpochMs: nowMs,
    bucket: unit,
    totals: counts(total),
    byModel: groups(byModel),
    byPurpose: groups(byPurpose),
    byEndpoint: groups(byEndpoint),
    byProvider: groups(byProvider),
    series,
  };
}

/** GET /api/metrics `llm.call`: time, outcome and latency of each call in [since, until]. */
export function listLlmCallSamples(db: Database, sinceMs: number, untilMs: number): LlmCallSample[] {
  const rows = db.prepare(`
    SELECT occurred_at_epoch, outcome, latency_ms
    FROM llm_calls
    WHERE occurred_at_epoch >= ? AND occurred_at_epoch <= ?
  `).all(sinceMs, untilMs) as Array<{ occurred_at_epoch: number; outcome: string; latency_ms: number | null }>;
  return rows.map(row => ({ occurredAtEpochMs: row.occurred_at_epoch, ok: row.outcome === 'ok', latencyMs: row.latency_ms }));
}
