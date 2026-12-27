import {
  OBSERVER_QUEUE_WARN_BYTES, removeIfHeld,
  type ObserverInputQueue, type ObserverQueueEntry, type ObserverQueueStats,
} from '../../shared/observer-input-queue.js';
import { HOOK_SPOOL_SESSION_END_UNKNOWN_GRACE_MS } from '../../shared/hook-spool.js';
import { recordObserverQueueState } from '../../shared/observer-health.js';
import { SettingsDefaultsManager } from '../../shared/SettingsDefaultsManager.js';
import { isObserverCaptureEnabled } from '../../shared/observer-capture.js';
import { USER_SETTINGS_PATH } from '../../shared/paths.js';
import { logger } from '../../utils/logger.js';
import { DEFAULT_MAX_PAID_SENDS_PER_BATCH } from './paid-send-budget.js';
import { ingestObservation, ingestSummarize, type ObservationPayload, type SummarizePayload } from './http/shared.js';

/** Between safety sweeps, for inputs a hook left on disk while the worker stayed up. */
export const OBSERVER_QUEUE_SWEEP_INTERVAL_MS = 5 * 60_000;
/** Stores come in bursts; one drain shortly after a burst is enough. */
export const OBSERVER_QUEUE_STORE_DEBOUNCE_MS = 2_000;
/**
 * A younger file belongs to a hook handoff still in flight: the hook writes it,
 * then posts it. Feeding it now would only race that post.
 */
export const OBSERVER_QUEUE_MIN_AGE_MS = 15_000;

/**
 * Feeding is file and SQLite work that never leaves the event loop by itself:
 * at boot, 2,000 queued inputs kept /api/health waiting 17 s. The drain hands
 * the loop back after this long.
 */
export const OBSERVER_QUEUE_DRAIN_SLICE_MS = 25;

/**
 * - `queued`: the input is in the RAM buffer.
 * - `settled`: ingest stored, skipped or held it; its file is handled.
 * - `blocked`: it could not be taken now (buffer full, a DB error): it stays
 *   queued and its session's newer inputs wait behind it.
 * - `unknown_session`: a summary for a session the worker does not know. It
 *   waits like `blocked` through the grace window, then is held (D3).
 */
export type ObserverQueueFeedOutcome = 'queued' | 'settled' | 'blocked' | 'unknown_session';

export interface ObserverQueueDrainDeps {
  queue: ObserverInputQueue;
  /** True while the input is in the RAM buffer. */
  isLive(key: string): boolean;
  /** Room left in the RAM buffer as a whole. */
  hasRoom(): boolean;
  captureEnabled?(): boolean;
  feed(entry: ObserverQueueEntry, priorPaidSends: number): Promise<ObserverQueueFeedOutcome>;
  maxPaidSends?: number;
  recordHealth?(stats: ObserverQueueStats): void;
  now?(): number;
}

export interface ObserverQueueDrainResult {
  fed: number;
  settled: number;
  held: number;
  blockedSessions: number;
  stats: ObserverQueueStats;
}

/**
 * Feed one queued input through the same ingest its live route uses, carrying
 * its queue key so ingest neither writes a second file nor loses track of it.
 */
export async function feedObserverQueueEntry(entry: ObserverQueueEntry, priorPaidSends: number): Promise<ObserverQueueFeedOutcome> {
  const handoff = { observerQueueKey: entry.key, priorPaidSends };
  if (entry.kind === 'summarize') {
    const outcome = await ingestSummarize({
      ...(entry.payload as unknown as SummarizePayload),
      enqueuedAtEpochMs: entry.enqueuedAtEpochMs,
    }, undefined, handoff);
    if (outcome.status === 'accepted') return 'queued';
    if (outcome.status === 'unknown_session') return 'unknown_session';
    return outcome.reason === 'live_buffer_limit' ? 'blocked' : 'settled';
  }
  const result = await ingestObservation({
    ...(entry.payload as unknown as ObservationPayload),
    enqueuedAtEpochMs: entry.enqueuedAtEpochMs,
  }, handoff);
  if (!result.ok) return 'blocked';
  if ('status' in result) return result.reason === 'duplicate_or_live_buffer_limit' || result.reason === 'committed_lookup_failed' ? 'blocked' : 'settled';
  return 'queued';
}

/**
 * Re-feeds the durable observer queue into the RAM buffer: globally oldest
 * first, as room allows, with a per-session stop so a session's inputs keep
 * their order (a summary never overtakes its observations). Single-flight;
 * runs at boot, shortly after each stored result (a provider works again)
 * and on a slow safety sweep.
 *
 * Paid sends (D1): an input whose batch already spent its paid-send budget,
 * counting a send that may have been in flight at a crash, is held instead of
 * fed. Capture off (D2): queued inputs are held, nothing is sent unasked.
 */
export class ObserverQueueDrainer {
  private drainTask: Promise<void> | null = null;
  private drainPending = false;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private storeTimer: ReturnType<typeof setTimeout> | null = null;
  private warnedOverThreshold = false;
  private stopped = false;
  lastResult: ObserverQueueDrainResult | null = null;

  constructor(private readonly deps: ObserverQueueDrainDeps) {}

  /** Resolves when the drain that covers this request has finished. */
  requestDrain(): Promise<void> {
    if (this.drainTask) {
      this.drainPending = true;
      return this.drainTask;
    }
    this.drainTask = this.drainUntilSettled().finally(() => {
      this.drainTask = null;
      if (this.drainPending && !this.stopped) void this.requestDrain();
    });
    return this.drainTask;
  }

  /** A batch result was stored: some provider works, so queued inputs can follow. */
  notifyStored(): void {
    if (this.stopped || this.storeTimer) return;
    this.storeTimer = setTimeout(() => {
      this.storeTimer = null;
      void this.requestDrain();
    }, OBSERVER_QUEUE_STORE_DEBOUNCE_MS);
    this.storeTimer.unref?.();
  }

  start(): void {
    this.stopped = false;
    void this.requestDrain();
    if (!this.sweepTimer) {
      this.sweepTimer = setInterval(() => { void this.requestDrain(); }, OBSERVER_QUEUE_SWEEP_INTERVAL_MS);
      this.sweepTimer.unref?.();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    if (this.storeTimer) clearTimeout(this.storeTimer);
    this.storeTimer = null;
  }

  async drainOnce(): Promise<ObserverQueueDrainResult> {
    const { queue } = this.deps;
    const now = this.deps.now?.() ?? Date.now();
    const maxPaidSends = this.deps.maxPaidSends ?? DEFAULT_MAX_PAID_SENDS_PER_BATCH;
    const captureEnabled = this.deps.captureEnabled?.() ?? true;
    const index = await queue.index();
    let fed = 0;
    let settled = 0;
    let held = 0;
    const blocked = new Set<string>();
    const left = new Set<string>();
    let sliceStart = performance.now();

    for (const item of index) {
      if (performance.now() - sliceStart > OBSERVER_QUEUE_DRAIN_SLICE_MS) {
        await new Promise<void>(resolve => setImmediate(resolve));
        sliceStart = performance.now();
      }
      if (this.stopped) break;
      if (this.deps.isLive(item.key)) continue;
      if (now - item.enqueuedAtEpochMs < OBSERVER_QUEUE_MIN_AGE_MS) continue;
      const sessionKey = JSON.stringify([item.contentSessionId, item.platformSource]);
      if (captureEnabled && blocked.has(sessionKey)) continue;
      if (captureEnabled && !this.deps.hasRoom()) break;
      if (removeIfHeld(queue, item.key)) { left.add(item.key); continue; }
      if (!captureEnabled) {
        if (queue.hold(item.key, 'observer_capture_disabled')) { held++; left.add(item.key); }
        continue;
      }

      const entry = queue.read(item.key);
      if (!entry) continue;
      // A claim still marked at this point outlived its worker: the batch may
      // have been sent, so it counts as one paid send.
      let paidSends = entry.paidSends;
      if (entry.inFlightSinceEpochMs) {
        paidSends += 1;
        queue.recordPaidSends(entry.key, paidSends);
      }
      if (paidSends >= maxPaidSends) {
        if (queue.hold(entry.key, 'paid_send_budget_spent')) { held++; left.add(entry.key); }
        continue;
      }

      let outcome: ObserverQueueFeedOutcome;
      try {
        outcome = await this.deps.feed(entry, paidSends);
      } catch (error) {
        logger.warn('QUEUE', 'Feeding a queued observer input failed; it stays queued', { key: entry.key },
          error instanceof Error ? error : new Error(String(error)));
        outcome = 'blocked';
      }
      if (outcome === 'queued') {
        fed++;
        // Dropped again at once (the provider cooldown discarded it): the rest
        // of this session would only repeat that.
        if (!this.deps.isLive(entry.key)) blocked.add(sessionKey);
      } else if (outcome === 'settled') {
        settled++;
        left.add(entry.key);
      } else if (outcome === 'unknown_session') {
        // The session's init may still land inside the grace window; past it,
        // it never will. Its newer inputs are not held back: an observation is
        // what creates a session (the hook spool drain reasons the same way).
        if (now - entry.enqueuedAtEpochMs > HOOK_SPOOL_SESSION_END_UNKNOWN_GRACE_MS
          && queue.hold(entry.key, 'unknown_session')) { held++; left.add(entry.key); }
      } else {
        blocked.add(sessionKey);
      }
    }

    const stats = await queue.stats(index.filter(item => !left.has(item.key)));
    this.report(stats);
    const result = { fed, settled, held, blockedSessions: blocked.size, stats };
    this.lastResult = result;
    if (fed > 0 || settled > 0 || held > 0) {
      logger.info('QUEUE', 'Drained durable observer queue', { fed, settled, held, blockedSessions: blocked.size,
        queued: stats.files, heldTotal: stats.heldFiles });
    }
    return result;
  }

  private report(stats: ObserverQueueStats): void {
    if (stats.overWarnThreshold && !this.warnedOverThreshold) {
      logger.warn('QUEUE', 'Durable observer queue is above 1 GB; nothing is deleted for size', {
        bytes: stats.bytes, heldBytes: stats.heldBytes, files: stats.files, heldFiles: stats.heldFiles,
        directory: this.deps.queue.directory,
      });
    }
    this.warnedOverThreshold = stats.overWarnThreshold;
    try {
      this.deps.recordHealth?.(stats);
    } catch (error) {
      logger.warn('QUEUE', 'Could not record the durable observer queue in observer health', {},
        error instanceof Error ? error : new Error(String(error)));
    }
  }

  private async drainUntilSettled(): Promise<void> {
    do {
      this.drainPending = false;
      try {
        await this.drainOnce();
      } catch (error) {
        logger.warn('QUEUE', 'Durable observer queue drain failed; the next trigger retries', {
          directory: this.deps.queue.directory,
        }, error instanceof Error ? error : new Error(String(error)));
      }
    } while (this.drainPending && !this.stopped);
  }
}

/** Observer health's view of the queue (src/shared/observer-health.ts). */
export function recordObserverQueueHealth(stats: ObserverQueueStats): void {
  recordObserverQueueState({
    files: stats.files,
    bytes: stats.bytes,
    heldFiles: stats.heldFiles,
    heldBytes: stats.heldBytes,
    oldestEnqueuedAt: stats.oldestEnqueuedAtEpochMs,
    overWarnThreshold: stats.overWarnThreshold,
    warnThresholdBytes: OBSERVER_QUEUE_WARN_BYTES,
  });
}

export function observerCaptureEnabledNow(): boolean {
  return isObserverCaptureEnabled(SettingsDefaultsManager.loadFromFile(USER_SETTINGS_PATH));
}
