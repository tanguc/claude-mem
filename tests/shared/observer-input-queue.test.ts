import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, openSync, closeSync, ftruncateSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  ObserverInputQueue, OBSERVER_QUEUE_WARN_BYTES, observerQueueKeyFor,
} from '../../src/shared/observer-input-queue.js';
import { readObserverHealth, recordObserverQueueState } from '../../src/shared/observer-health.js';

let dir: string;
let queue: ObserverInputQueue;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'observer-queue-'));
  queue = new ObserverInputQueue(join(dir, 'observer-queue'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const observation = (toolUseId: string, extra: Record<string, unknown> = {}) => ({
  contentSessionId: 'session-a', platformSource: 'claude', toolName: 'Read', toolInput: { file_path: 'a.ts' }, toolUseId, ...extra,
});

describe('durable observer queue', () => {
  it('writes one file per input and keeps the first time and paid sends on a re-delivery', () => {
    const first = queue.write('observation', observation('t1'), { enqueuedAtEpochMs: 1_000 });
    expect(first.status).toBe('written');
    queue.recordPaidSends(first.key, 1);
    const again = queue.write('observation', observation('t1', { telemetryToolEpochMs: 99 }), { enqueuedAtEpochMs: 5_000 });
    expect(again).toEqual({ key: first.key, status: 'exists' });
    const stored = queue.read(first.key)!;
    expect(stored.enqueuedAtEpochMs).toBe(1_000);
    expect(stored.paidSends).toBe(1);
  });

  it('keys an event by its identity, not by timing or telemetry fields', () => {
    const a = observerQueueKeyFor('summarize', { contentSessionId: 's', platformSource: 'claude', lastAssistantMessage: 'done' });
    const b = observerQueueKeyFor('summarize', { contentSessionId: 's', platformSource: 'claude', lastAssistantMessage: 'done', observedModel: 'x' });
    expect(a).toBe(b);
    expect(observerQueueKeyFor('summarize', { contentSessionId: 's', platformSource: 'claude', lastAssistantMessage: 'other' })).not.toBe(a);
  });

  it('indexes queued inputs oldest first across sessions and leaves held ones out', async () => {
    queue.write('observation', observation('late'), { enqueuedAtEpochMs: 3_000 });
    queue.write('observation', { ...observation('early'), contentSessionId: 'session-b' }, { enqueuedAtEpochMs: 1_000 });
    const middle = queue.write('summarize', { contentSessionId: 'session-a', platformSource: 'claude', lastAssistantMessage: 'm' }, { enqueuedAtEpochMs: 2_000 });
    expect((await queue.index()).map(entry => entry.enqueuedAtEpochMs)).toEqual([1_000, 2_000, 3_000]);
    expect(queue.hold(middle.key, 'unknown_session')).toBe(true);
    expect((await queue.index()).map(entry => entry.enqueuedAtEpochMs)).toEqual([1_000, 3_000]);
    expect(queue.isHeld(middle.key)).toBe(true);
    const held = JSON.parse(readFileSync(queue.heldPathFor(middle.key), 'utf-8'));
    expect(held.heldReason).toBe('unknown_session');
    // A held input is never queued again by a re-delivery.
    expect(queue.write('summarize', { contentSessionId: 'session-a', platformSource: 'claude', lastAssistantMessage: 'm' }).status).toBe('held');
  });

  it('releases held inputs back to the queue with a fresh paid-send count, by reason', async () => {
    const spent = queue.write('observation', observation('spent'), { enqueuedAtEpochMs: 1_000 });
    queue.recordPaidSends(spent.key, 2);
    queue.markInFlight(spent.key);
    const unknown = queue.write('observation', observation('unknown'), { enqueuedAtEpochMs: 2_000 });
    expect(queue.hold(spent.key, 'paid_send_budget_spent')).toBe(true);
    expect(queue.hold(unknown.key, 'unknown_session')).toBe(true);

    expect(queue.releaseHeld('paid_send_budget_spent')).toEqual({ released: 1, skipped: 1 });
    expect(queue.isHeld(spent.key)).toBe(false);
    const back = queue.read(spent.key)!;
    expect(back.paidSends).toBe(0);
    expect(back.inFlightSinceEpochMs).toBeNull();
    expect(back.enqueuedAtEpochMs).toBe(1_000);
    expect(back.heldReason).toBeUndefined();
    expect(queue.isHeld(unknown.key)).toBe(true);

    expect(queue.releaseHeld()).toEqual({ released: 1, skipped: 0 });
    expect((await queue.index()).map(entry => entry.enqueuedAtEpochMs)).toEqual([1_000, 2_000]);
  });

  it('keeps a re-queued copy and drops the held one; nothing held is a no-op', () => {
    expect(queue.releaseHeld()).toEqual({ released: 0, skipped: 0 });
    const { key } = queue.write('observation', observation('dup'), { enqueuedAtEpochMs: 1_000 });
    expect(queue.hold(key, 'paid_send_budget_spent')).toBe(true);
    // the same event queued again by hand while the held copy exists
    writeFileSync(queue.pathFor(key), JSON.stringify({ kind: 'observation', payload: observation('dup'), enqueuedAtEpochMs: 7_000, paidSends: 1, inFlightSinceEpochMs: null }));
    expect(queue.releaseHeld()).toEqual({ released: 1, skipped: 0 });
    expect(queue.read(key)!.enqueuedAtEpochMs).toBe(7_000);
    expect(queue.isHeld(key)).toBe(false);
  });

  it('tracks a claim in flight and clears it when the paid send is recorded', () => {
    const { key } = queue.write('observation', observation('t'));
    queue.markInFlight(key);
    expect(queue.read(key)!.inFlightSinceEpochMs).toBeGreaterThan(0);
    queue.recordPaidSends(key, 1);
    expect(queue.read(key)!.inFlightSinceEpochMs).toBeNull();
    expect(queue.read(key)!.paidSends).toBe(1);
  });

  it('quarantines a corrupt file instead of feeding or deleting it', async () => {
    mkdirSync(queue.directory, { recursive: true });
    writeFileSync(join(queue.directory, 'observation-bad.json'), '{not json');
    expect(await queue.index()).toEqual([]);
    expect(existsSync(join(queue.corruptDirectory, 'observation-bad.json'))).toBe(true);
  });

  it('reports a queue above 1 GB, held inputs included, and deletes nothing for size', async () => {
    queue.write('observation', observation('small'));
    mkdirSync(queue.heldDirectory, { recursive: true });
    // A sparse file: over the threshold on paper, no real disk use.
    const big = join(queue.heldDirectory, 'observation-big.json');
    const fd = openSync(big, 'w');
    ftruncateSync(fd, OBSERVER_QUEUE_WARN_BYTES + 1);
    closeSync(fd);
    const stats = await queue.stats();
    expect(stats.files).toBe(1);
    expect(stats.heldFiles).toBe(1);
    expect(stats.heldBytes).toBe(OBSERVER_QUEUE_WARN_BYTES + 1);
    expect(stats.overWarnThreshold).toBe(true);
    expect(existsSync(big)).toBe(true);

    const healthPath = join(dir, 'observer-health.json');
    recordObserverQueueState({
      files: stats.files, bytes: stats.bytes, heldFiles: stats.heldFiles, heldBytes: stats.heldBytes,
      oldestEnqueuedAt: stats.oldestEnqueuedAtEpochMs, overWarnThreshold: stats.overWarnThreshold,
      warnThresholdBytes: OBSERVER_QUEUE_WARN_BYTES,
    }, healthPath);
    expect(readObserverHealth(healthPath)?.observerQueue).toMatchObject({
      files: 1, heldFiles: 1, heldBytes: OBSERVER_QUEUE_WARN_BYTES + 1, overWarnThreshold: true,
    });
  });
});
