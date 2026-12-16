import express, { Request, Response } from 'express';
import { DatabaseManager } from '../../DatabaseManager.js';
import { BaseRouteHandler } from '../BaseRouteHandler.js';
import { LLM_USAGE_WINDOWS, parseLlmUsageWindow } from '../../../sqlite/llm-calls.js';

/**
 * GET /api/llm-usage?window=1h|24h|7d|30d (default 24h): claude-mem's own LLM
 * traffic from the llm_calls ledger, for the viewer and external clients
 * (AyBar decodes it in Swift, so the shape is kept flat and stable).
 *
 * {
 *   "window": "24h",
 *   "sinceEpochMs": 1765800000000, "untilEpochMs": 1765886400000,
 *   "bucket": "hour",                       // "5m" for 1h, "hour" for 24h, "day" for 7d/30d
 *   "totals": Counts & { "errorsByOutcome": { "rate_limited": 3 } },
 *   "byModel":    [Group],                  // key: model id as sent ("unknown" when not known)
 *   "byPurpose":  [Group],                  // key: init | observation | summary | field_compression |
 *                                           //      telegram_wrapup | observer | work_view_refresh |
 *                                           //      work_view_copy | knowledge | other
 *   "byEndpoint": [Group],                  // key: "primary" or a CLAUDE_MEM_OBSERVER_FALLBACKS name
 *   "byProvider": [Group],                  // key: openai-compatible | openrouter | gemini | claude
 *   "series": [{ "startEpochMs", "requests", "errors", "inputTokens", "outputTokens", "cacheReadTokens" }]
 * }
 * Counts = { requests, errors, inputTokens, outputTokens, cacheReadTokens,
 *            requestsWithoutUsage, avgLatencyMs (number | null) }
 * Group  = Counts & { key, errorsByOutcome }, sorted by requests, descending.
 *
 * inputTokens is the whole prompt as the provider counted it, cache reads
 * included; cacheReadTokens is the cached part of it. Requests that reported
 * no usage add nothing to the token sums and are counted in
 * requestsWithoutUsage. errors = requests whose outcome is not "ok"; outcomes:
 * rate_limited, quota_exhausted, auth, unavailable, aborted, other. Series
 * buckets are gap-filled; hour and day buckets start on local-time boundaries.
 */
export class LlmUsageRoutes extends BaseRouteHandler {
  constructor(private dbManager: DatabaseManager) {
    super();
  }

  setupRoutes(app: express.Application): void {
    app.get('/api/llm-usage', this.handleGetLlmUsage.bind(this));
  }

  private handleGetLlmUsage = this.wrapHandler((req: Request, res: Response): void => {
    const window = parseLlmUsageWindow(req.query.window);
    if (!window) {
      this.badRequest(res, `window must be one of ${LLM_USAGE_WINDOWS.join(', ')}`);
      return;
    }
    res.json(this.dbManager.getSessionStore().getLlmUsage(window));
  });
}
