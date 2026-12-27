import { EventEmitter } from 'events';
import type { PendingMessage, PendingMessageWithId } from '../worker-types.js';
import { logger } from '../../utils/logger.js';
import { LIVE_OBSERVER_MAX_AGE_MS, LIVE_OBSERVER_MAX_SESSION_MESSAGES, LIVE_OBSERVER_MAX_TOTAL_MESSAGES } from '../../shared/observer-work-policy.js';

export const IDLE_TIMEOUT_MS = 3 * 60 * 1000;

/**
 * While a drain is idle it waits in slices of at most this length, so a
 * shouldReleaseIdleSlot check (see DrainOptions) is re-evaluated at this
 * cadence instead of only after the full idle timeout (#5376).
 */
const IDLE_WAIT_SLICE_MS = 1_000;

interface BufferedMessage {
  id: number;
  message: PendingMessage;
  claimed: boolean;
  /**
   * Set aside after its batch spent its PaidSendBudget (paid-send-budget.ts):
   * never claimed or resent again, and not counted as pending, so newer work
   * behind it keeps flowing. It stays in RAM, visible to getParkedMessages,
   * until it expires or the session ends.
   */
  parked: boolean;
  /** The `x-client-request-id` of the batch's sends, so a parked message can be traced to them. */
  parkedClientAttemptId?: string;
  enqueuedAt: number;
  bufferedAt: number;
}

/**
 * The durable observer queue behind this buffer (observer-input-queue.ts).
 * The buffer is a bounded RAM window over it: each message that carries a
 * `durableKey` has a file on disk, and the buffer reports what happens to it.
 */
export interface DurableInputSink {
  /** Claimed into a batch: a send may follow. */
  claimed(key: string): void;
  /** The claim ended without a store; the message is pending again. */
  released(key: string): void;
  /** Left RAM without a store (cap, outage, session end): the file stays queued for re-feeding. */
  dropped(key: string): void;
  /** Its observation or summary is stored: the file goes. */
  stored(key: string): void;
  /** Kept on disk but never sent again automatically. */
  held(key: string, reason: DurableHoldReason): void;
}

export type DurableHoldReason = 'paid_send_budget_spent' | 'observer_capture_disabled';

export interface DrainOptions {
  sessionDbId: number;
  signal: AbortSignal;
  onIdleTimeout?: () => void;
  idleTimeoutMs?: number;
  /**
   * Checked each time an idle drain finishes a wait slice: return true to
   * end the drain early through the onIdleTimeout path. The production
   * caller passes "another session is parked waiting for a concurrency
   * slot" — an idle generator otherwise holds its slot for the full
   * IDLE_TIMEOUT_MS while parked sessions starve (#5376).
   */
  shouldReleaseIdleSlot?: () => boolean;
}

/**
 * Per-session in-RAM observation buffer: the bounded window the generators
 * claim from. It replaced the durable `pending_messages` SQLite queue, whose
 * replays after a crash regenerated duplicate observations or looped (the
 * retry storm).
 *
 * Durability now lives beside it, in the durable observer queue
 * (observer-input-queue.ts): ingest writes each input to disk before it is
 * buffered here, and the buffer tells the queue (DurableInputSink) when an
 * input is stored, held, claimed or dropped. Dropping an input from RAM (caps,
 * outages, session end) never loses it; the drain feeds it back later. The
 * replay guards are the committed-tool-use receipts and the paid-send counts
 * persisted per input, not this buffer.
 *
 * confirm()/resetClaimed() are in-process control flow within a single live
 * generator pass (drop a stored batch; re-yield a batch that couldn't be
 * stored yet because the memory session id wasn't captured).
 */
export class SessionMessageBuffer {
  private readonly buffers = new Map<number, BufferedMessage[]>();
  private readonly events = new Map<number, EventEmitter>();
  private readonly seenToolUseIds = new Map<number, Set<string>>();
  private nextId = 1;
  /** Inputs discarded by expiry over this worker's lifetime (#6391). */
  private expiredInputCount = 0;

  /** Durable keys in RAM, so a re-feed or re-delivery of the same input is not buffered twice. */
  private readonly liveKeys = new Set<string>();

  constructor(
    private readonly onMutate?: () => void,
    private readonly sink?: DurableInputSink,
  ) {}

  /** True while the input with this durable key is in RAM (pending, claimed or parked). */
  isLive(durableKey: string): boolean {
    return this.liveKeys.has(durableKey);
  }

  /** Room for one more message in this session, and in the buffer as a whole. */
  hasRoom(sessionDbId?: number): boolean {
    if (this.totalBuffered() >= LIVE_OBSERVER_MAX_TOTAL_MESSAGES) return false;
    return sessionDbId === undefined
      || (this.buffers.get(sessionDbId)?.length ?? 0) < LIVE_OBSERVER_MAX_SESSION_MESSAGES;
  }

  /** Total live inputs discarded by expiry, for the worker's status output. */
  getExpiredInputCount(): number {
    return this.expiredInputCount;
  }

  /**
   * Append a message. Returns its id, or 0 for a duplicate/full buffer.
   * Dedup matches the old partial UNIQUE(content_session_id,
   * tool_use_id) index: only observations that carry a toolUseId are deduped,
   * and only against others in the same session for this worker's lifetime.
   */
  enqueue(sessionDbId: number, message: PendingMessage, enqueuedAt = Date.now()): number {
    this.pruneExpired();
    if (message.durableKey && this.liveKeys.has(message.durableKey)) return 0;
    const toolUseId = message.toolUseId;
    if (toolUseId) {
      const seen = this.getSeen(sessionDbId);
      if (seen.has(toolUseId)) {
        return 0;
      }
    }

    // Keep in-flight paid work intact; reject new work when the RAM window is
    // full. A message with a durable file waits on disk and is fed again as
    // room frees up (observer-queue-drain.ts); one without is skipped.
    if ((this.buffers.get(sessionDbId)?.length ?? 0) >= LIVE_OBSERVER_MAX_SESSION_MESSAGES
      || this.totalBuffered() >= LIVE_OBSERVER_MAX_TOTAL_MESSAGES) {
      logger.debug('QUEUE', 'Live observer buffer full; skipping event', { sessionId: sessionDbId });
      return 0;
    }
    if (toolUseId) this.getSeen(sessionDbId).add(toolUseId);

    const id = this.nextId++;
    if (message.durableKey) this.liveKeys.add(message.durableKey);
    this.getList(sessionDbId).push({ id, message, claimed: false, parked: false, enqueuedAt, bufferedAt: Date.now() });
    this.onMutate?.();
    this.signal(sessionDbId);
    return id;
  }

  /**
   * Remove a finished message by id. Returns 1 if found, 0 otherwise.
   * `stored` (the default) deletes its durable file; a hold reason keeps the
   * file in held/ (the batch was answered but nothing could be stored, and
   * its paid sends are spent).
   */
  confirm(messageId: number, disposition: 'stored' | { hold: DurableHoldReason } = 'stored'): number {
    for (const list of this.buffers.values()) {
      const idx = list.findIndex(m => m.id === messageId);
      if (idx !== -1) {
        const [removed] = list.splice(idx, 1);
        const key = removed.message.durableKey;
        if (key) {
          this.liveKeys.delete(key);
          if (disposition === 'stored') this.sink?.stored(key);
          else this.sink?.held(key, disposition.hold);
        }
        this.onMutate?.();
        return 1;
      }
    }
    return 0;
  }

  /** Un-claim all messages for a session so the iterator re-yields them. */
  resetClaimed(sessionDbId: number): number {
    const list = this.buffers.get(sessionDbId);
    if (!list) return 0;
    let reset = 0;
    for (const m of list) {
      if (m.claimed) {
        m.claimed = false;
        if (m.message.durableKey) this.sink?.released(m.message.durableKey);
        reset++;
      }
    }
    if (reset > 0) {
      this.pruneExpired();
      this.onMutate?.();
      this.signal(sessionDbId);
    }
    return reset;
  }

  /**
   * Park the given messages of a session: un-claim them and never yield them
   * again. Returns the ids actually parked (already-stored ids are gone).
   */
  park(sessionDbId: number, messageIds: readonly number[], clientAttemptId: string): number[] {
    const wanted = new Set(messageIds);
    const parkedIds: number[] = [];
    for (const m of this.buffers.get(sessionDbId) ?? []) {
      if (wanted.has(m.id) && !m.parked) {
        m.parked = true;
        m.parkedClientAttemptId = clientAttemptId;
        m.claimed = false;
        if (m.message.durableKey) this.sink?.held(m.message.durableKey, 'paid_send_budget_spent');
        parkedIds.push(m.id);
      }
    }
    if (parkedIds.length > 0) this.onMutate?.();
    return parkedIds;
  }

  getParkedMessages(sessionDbId: number): Array<{ messageId: number; clientAttemptId: string | undefined }> {
    return (this.buffers.get(sessionDbId) ?? [])
      .filter(m => m.parked)
      .map(m => ({ messageId: m.id, clientAttemptId: m.parkedClientAttemptId }));
  }

  /** Drop everything buffered for a session. */
  clear(sessionDbId: number): number {
    const cleared = this.buffers.get(sessionDbId)?.length ?? 0;
    this.releaseFromRam(sessionDbId, this.buffers.get(sessionDbId) ?? []);
    this.buffers.delete(sessionDbId);
    // Mirror dispose(): drop the dedup set too. Otherwise a clear() not followed
    // by dispose() leaves seenToolUseIds intact, so a later enqueue carrying a
    // previously-seen toolUseId is silently suppressed (returns 0) and lost.
    this.seenToolUseIds.delete(sessionDbId);
    if (cleared > 0) {
      this.onMutate?.();
    }
    return cleared;
  }

  /**
   * Drop everything buffered for a session but keep its dedup set, so neither
   * work already stored nor work just discarded can be enqueued and sent
   * again by a later hook or transcript replay (#5405).
   */
  discardKeepingDedup(sessionDbId: number, holdReason?: DurableHoldReason): number {
    const discarded = this.buffers.get(sessionDbId)?.length ?? 0;
    this.releaseFromRam(sessionDbId, this.buffers.get(sessionDbId) ?? [], holdReason);
    this.buffers.delete(sessionDbId);
    if (discarded > 0) this.onMutate?.();
    return discarded;
  }

  /**
   * Drop messages outside the request currently in flight, preserving its
   * claimed evidence and every seen tool ID. Re-enabling capture does not
   * authorize another send of a completed, parked, or discarded event.
   */
  clearUnclaimed(sessionDbId: number, holdReason?: DurableHoldReason): number {
    const list = this.buffers.get(sessionDbId);
    if (!list) return 0;
    const kept = list.filter(message => message.claimed);
    const removed = list.filter(message => !message.claimed);
    const cleared = removed.length;
    if (cleared === 0) return 0;
    this.releaseFromRam(sessionDbId, removed, holdReason);

    if (kept.length === 0) {
      this.buffers.delete(sessionDbId);
    } else {
      this.buffers.set(sessionDbId, kept);
    }
    this.onMutate?.();
    return cleared;
  }

  /** Forget a session entirely (buffer, dedup set, event emitter). */
  dispose(sessionDbId: number): void {
    this.releaseFromRam(sessionDbId, this.buffers.get(sessionDbId) ?? []);
    this.buffers.delete(sessionDbId);
    this.seenToolUseIds.delete(sessionDbId);
    this.events.get(sessionDbId)?.removeAllListeners();
    this.events.delete(sessionDbId);
  }

  /** Messages still to be sent: parked ones are excluded, nothing will send them. */
  getPendingCount(sessionDbId: number): number {
    this.pruneExpired();
    return (this.buffers.get(sessionDbId) ?? []).filter(m => !m.parked).length;
  }

  getTotalDepth(): number {
    this.pruneExpired();
    let total = 0;
    for (const list of this.buffers.values()) {
      total += list.filter(m => !m.parked).length;
    }
    return total;
  }

  getMessagesByIds(sessionDbId: number, messageIds: number[]): PendingMessageWithId[] {
    if (messageIds.length === 0) {
      return [];
    }

    const lookup = new Map<number, PendingMessageWithId>();
    for (const buffered of this.buffers.get(sessionDbId) ?? []) {
      lookup.set(buffered.id, {
        ...buffered.message,
        _persistentId: buffered.id,
        _originalTimestamp: buffered.enqueuedAt,
      });
    }

    const messages: PendingMessageWithId[] = [];
    for (const messageId of messageIds) {
      const message = lookup.get(messageId);
      if (message) {
        messages.push(message);
      }
    }
    return messages;
  }

  peekTypes(sessionDbId: number): Array<{ message_type: string; tool_name: string | null }> {
    this.pruneExpired();
    return (this.buffers.get(sessionDbId) ?? []).filter(m => !m.parked).map(m => ({
      message_type: m.message.type,
      tool_name: m.message.tool_name ?? null
    }));
  }

  /**
   * Drain buffered messages as they arrive. Yields one unclaimed message at a
   * time; when the buffer is empty it waits on the per-session event emitter
   * until a new message is enqueued, the abort signal fires, or the idle
   * timeout elapses (which triggers onIdleTimeout and ends the iterator so the
   * SDK subprocess is killed).
   */
  async *drain(options: DrainOptions): AsyncIterableIterator<PendingMessageWithId> {
    const { sessionDbId, signal, onIdleTimeout, idleTimeoutMs = IDLE_TIMEOUT_MS } = options;
    let lastActivityTime = Date.now();

    while (!signal.aborted) {
      const claimed = this.claimNext(sessionDbId);
      if (claimed) {
        yield {
          ...claimed.message,
          _persistentId: claimed.id,
          _originalTimestamp: claimed.enqueuedAt
        };
        // The idle clock starts when the consumer comes back for the next
        // message, so the time it spends answering this one does not eat
        // into the idle window.
        lastActivityTime = Date.now();
        continue;
      }

      const received = await this.waitForMessage(sessionDbId, signal, Math.min(idleTimeoutMs, IDLE_WAIT_SLICE_MS));
      if (!received && !signal.aborted) {
        const idleDuration = Date.now() - lastActivityTime;
        if (idleDuration >= idleTimeoutMs) {
          logger.info('SESSION', 'Idle timeout reached, triggering abort to kill subprocess', {
            sessionDbId,
            idleDurationMs: idleDuration,
            thresholdMs: idleTimeoutMs
          });
          onIdleTimeout?.();
          return;
        }
        if (options.shouldReleaseIdleSlot?.()) {
          logger.info('SESSION', 'Releasing idle slot early: other sessions are waiting for a slot', {
            sessionDbId,
            idleDurationMs: idleDuration,
            thresholdMs: idleTimeoutMs
          });
          onIdleTimeout?.();
          return;
        }
      } else {
        lastActivityTime = Date.now();
      }
    }
  }

  /**
   * Claim the FIFO head without waiting. Messages `passes` allows stay where
   * they are and the next one is tried; any other message that is not accepted
   * is a barrier.
   */
  claimNextMatching(
    sessionDbId: number,
    accepts: (message: PendingMessageWithId) => boolean,
    passes: (message: PendingMessageWithId) => boolean = () => false,
  ): PendingMessageWithId | null {
    this.pruneExpired();
    for (const next of this.buffers.get(sessionDbId) ?? []) {
      if (next.claimed || next.parked) continue;
      const message = { ...next.message, _persistentId: next.id, _originalTimestamp: next.enqueuedAt };
      if (!accepts(message)) {
        if (passes(message)) continue;
        return null;
      }
      next.claimed = true;
      if (next.message.durableKey) this.sink?.claimed(next.message.durableKey);
      this.onMutate?.();
      return message;
    }
    return null;
  }

  private claimNext(sessionDbId: number): BufferedMessage | null {
    this.pruneExpired();
    const list = this.buffers.get(sessionDbId);
    if (!list) return null;
    const next = list.find(m => !m.claimed && !m.parked);
    if (!next) return null;
    next.claimed = true;
    if (next.message.durableKey) this.sink?.claimed(next.message.durableKey);
    this.onMutate?.();
    return next;
  }

  private totalBuffered(): number {
    let total = 0;
    for (const list of this.buffers.values()) total += list.length;
    return total;
  }

  /**
   * Messages leave RAM without a store. A durable one keeps its file: queued
   * again for the drain, or held when `holdReason` says so. Its tool id leaves
   * the dedup set, so the re-feed of that same file is admitted; the file key
   * and the committed-tool-use receipts keep it from being stored twice.
   * Parked messages were already held when they were parked.
   */
  private releaseFromRam(sessionDbId: number, messages: readonly BufferedMessage[], holdReason?: DurableHoldReason): void {
    const seen = this.seenToolUseIds.get(sessionDbId);
    for (const buffered of messages) {
      const key = buffered.message.durableKey;
      if (!key) continue;
      this.liveKeys.delete(key);
      if (buffered.parked) continue;
      if (buffered.message.toolUseId) seen?.delete(buffered.message.toolUseId);
      if (holdReason) this.sink?.held(key, holdReason);
      else this.sink?.dropped(key);
    }
  }

  /**
   * Expire only unsent work without a durable file. A paid request already in
   * flight may finish; a message with a durable file never expires (its input
   * waits for a provider, however long that takes).
   */
  private pruneExpired(): void {
    const cutoff = Date.now() - LIVE_OBSERVER_MAX_AGE_MS;
    let skipped = 0;
    for (const [sessionDbId, list] of this.buffers) {
      const live = list.filter(message => message.claimed || message.message.durableKey || message.bufferedAt > cutoff);
      skipped += list.length - live.length;
      if (live.length !== list.length) this.buffers.set(sessionDbId, live);
    }
    if (skipped > 0) {
      // No replay is scheduled: the input is gone, so the only thing this can
      // still do is make the loss visible (#6391).
      this.expiredInputCount += skipped;
      logger.warn('QUEUE', 'Skipped expired live observer inputs; no replay scheduled', {
        skipped,
        total: this.expiredInputCount,
      });
      this.onMutate?.();
    }
  }

  private waitForMessage(sessionDbId: number, signal: AbortSignal, timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const events = this.getEvents(sessionDbId);
      let timeoutId: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timeoutId !== undefined) {
          clearTimeout(timeoutId);
        }
        events.off('message', onMessage);
        signal.removeEventListener('abort', onAbort);
      };

      const onMessage = () => {
        cleanup();
        resolve(true);
      };
      const onAbort = () => {
        cleanup();
        resolve(false);
      };
      const onTimeout = () => {
        cleanup();
        resolve(false);
      };

      events.once('message', onMessage);
      signal.addEventListener('abort', onAbort, { once: true });
      timeoutId = setTimeout(onTimeout, timeoutMs);
    });
  }

  private getList(sessionDbId: number): BufferedMessage[] {
    let list = this.buffers.get(sessionDbId);
    if (!list) {
      list = [];
      this.buffers.set(sessionDbId, list);
    }
    return list;
  }

  private getSeen(sessionDbId: number): Set<string> {
    let seen = this.seenToolUseIds.get(sessionDbId);
    if (!seen) {
      seen = new Set<string>();
      this.seenToolUseIds.set(sessionDbId, seen);
    }
    return seen;
  }

  private getEvents(sessionDbId: number): EventEmitter {
    let events = this.events.get(sessionDbId);
    if (!events) {
      events = new EventEmitter();
      this.events.set(sessionDbId, events);
    }
    return events;
  }

  private signal(sessionDbId: number): void {
    this.events.get(sessionDbId)?.emit('message');
  }
}
