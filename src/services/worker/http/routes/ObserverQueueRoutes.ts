import express, { Request, Response } from 'express';
import { BaseRouteHandler } from '../BaseRouteHandler.js';
import { requireLocalhost } from '../middleware.js';
import type { ObserverInputQueue, ObserverQueueHoldReason } from '../../../../shared/observer-input-queue.js';

const HOLD_REASONS: readonly ObserverQueueHoldReason[] = ['paid_send_budget_spent', 'observer_capture_disabled', 'unknown_session'];

export interface ObserverQueueRouteDeps {
  queue: ObserverInputQueue;
  /** Wake the drainer so released inputs are fed now rather than on its next tick. */
  onReleased(): void;
}

/**
 * POST /api/observer-queue/release-held[?reason=<hold reason>] (localhost only):
 * puts held observer inputs back in the queue with a fresh paid-send count.
 * Answers { released, skipped }. An explicit owner action; nothing calls it
 * automatically, since a held input may already have been billed twice.
 */
export class ObserverQueueRoutes extends BaseRouteHandler {
  constructor(private readonly deps: ObserverQueueRouteDeps) {
    super();
  }

  setupRoutes(app: express.Application): void {
    app.post('/api/observer-queue/release-held', requireLocalhost, this.handleReleaseHeld.bind(this));
  }

  private handleReleaseHeld = this.wrapHandler(async (req: Request, res: Response): Promise<void> => {
    const raw = req.query.reason;
    let reason: ObserverQueueHoldReason | undefined;
    if (raw !== undefined) {
      if (typeof raw !== 'string' || !HOLD_REASONS.includes(raw as ObserverQueueHoldReason)) {
        this.badRequest(res, `reason must be one of ${HOLD_REASONS.join(', ')}`);
        return;
      }
      reason = raw as ObserverQueueHoldReason;
    }
    const result = this.deps.queue.releaseHeld(reason);
    if (result.released > 0) this.deps.onReleased();
    res.json(result);
  });
}
