/**
 * Observer inputs are durable (observer-input-queue.ts): nothing below drops
 * one that has a queue file. The caps bound the RAM window only; inputs past
 * them wait on disk and are fed as room frees up. The age limit applies only
 * to a RAM-only input whose queue file could not be written.
 */
export const LIVE_OBSERVER_MAX_AGE_MS = 30 * 60_000;
export const LIVE_OBSERVER_MAX_SESSION_MESSAGES = 128;
export const LIVE_OBSERVER_MAX_TOTAL_MESSAGES = 1_024;

export function isLiveObserverEvent(kind: string): kind is 'observation' | 'file_edit' | 'summarize' {
  return kind === 'observation' || kind === 'file_edit' || kind === 'summarize';
}
