import express, { Request, Response } from 'express';
import { BaseRouteHandler } from '../BaseRouteHandler.js';
import { logger } from '../../../../utils/logger.js';
import {
  METRICS_WINDOWS, metricsWindowMs, parseMetricsWindow, workerMetrics,
  type ChromaSnapshot, type LlmCallSample, type QueueSnapshot, type WorkerMetrics,
} from '../../worker-metrics.js';

export interface MetricsRouteDeps {
  /** llm_calls rows in [since, until]. */
  llmCalls(sinceMs: number, untilMs: number): LlmCallSample[];
  queue(): Promise<QueueSnapshot>;
  chroma(): ChromaSnapshot;
  metrics?: WorkerMetrics;
  now?(): number;
}

/**
 * GET /api/metrics?window=1h|24h (default 1h, 400 otherwise): worker health
 * for AyBar. The shape is a frozen contract decoded in Swift:
 *
 * {
 *   "window": "1h", "generatedAt": epochMs, "uptimeSec": n,
 *   "process": { "rssBytes", "heapUsedBytes", "cpuPercent" (null until a second has passed) },
 *   "queue": { "queued", "held", "oldestQueuedAgeSec" (null when empty) },
 *   "chroma": { "mode", "connected", "pendingRows", "consecutiveFailures", "lastErrorAt" (epoch ms | null) },
 *   "latency": { "<op>": { "count", "errors", "p50Ms", "p95Ms", "maxMs" } },  // all six ops, nulls when no data
 *   "series": [{ "startEpochMs", "queued" (null), "llmCalls", "llmErrors", "searchP95Ms" (null) }]
 * }
 *
 * ops: search.semantic, search.keyword_fallback, chroma.query, chroma.write,
 * hook.ingest, llm.call. Every op but llm.call is kept in memory and resets
 * when the worker restarts; llm.call is read from the llm_calls ledger.
 * series: 5-minute buckets for 1h, local-time hours for 24h, oldest first, gap-filled.
 */
export class MetricsRoutes extends BaseRouteHandler {
  constructor(private readonly deps: MetricsRouteDeps) {
    super();
  }

  setupRoutes(app: express.Application): void {
    app.get('/api/metrics', this.handleGetMetrics.bind(this));
  }

  private handleGetMetrics = this.wrapHandler(async (req: Request, res: Response): Promise<void> => {
    const window = parseMetricsWindow(req.query.window);
    if (!window) {
      this.badRequest(res, `window must be one of ${METRICS_WINDOWS.join(', ')}`);
      return;
    }
    const metrics = this.deps.metrics ?? workerMetrics;
    const queue = await metrics.sampleQueue(() => this.deps.queue());
    const nowMs = this.deps.now?.() ?? Date.now();
    let llmCalls: LlmCallSample[] = [];
    try {
      llmCalls = this.deps.llmCalls(nowMs - metricsWindowMs(window), nowMs);
    } catch (error) {
      // the rest of the report is still worth answering (the database may not be open yet)
      logger.warn('HTTP', 'Metrics could not read the llm call ledger', {}, error instanceof Error ? error : new Error(String(error)));
    }
    res.json(metrics.report({ window, nowMs, queue, chroma: this.deps.chroma(), llmCalls }));
  });
}
