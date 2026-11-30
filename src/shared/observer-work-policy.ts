/**
 * Live observer inputs are disposable, not a durable job queue. 30 minutes, not
 * 5: a busy session behind a rate-limited or slow observer builds a backlog of
 * 80-90 inputs, and at 5 minutes a third of a day's inputs were dropped.
 */
export const LIVE_OBSERVER_MAX_AGE_MS = 30 * 60_000;
export const LIVE_OBSERVER_MAX_SESSION_MESSAGES = 128;
export const LIVE_OBSERVER_MAX_TOTAL_MESSAGES = 1_024;

export function isLiveObserverEvent(kind: string): kind is 'observation' | 'file_edit' | 'summarize' {
  return kind === 'observation' || kind === 'file_edit' || kind === 'summarize';
}

export function isExpiredObserverEvent(capturedAt: number, now = Date.now()): boolean {
  return !Number.isFinite(capturedAt) || now - capturedAt >= LIVE_OBSERVER_MAX_AGE_MS;
}
