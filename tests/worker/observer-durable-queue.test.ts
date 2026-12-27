import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { SessionManager } from '../../src/services/worker/SessionManager.js';
import { ingestObservation, ingestSummarize, setIngestContext } from '../../src/services/worker/http/shared.js';
import { handleGeneratorExit } from '../../src/services/worker/session/GeneratorExitHandler.js';
import { paidSendBudgetForClaimedBatch } from '../../src/services/worker/paid-send-budget.js';
import {
  ObserverQueueDrainer, feedObserverQueueEntry, type ObserverQueueDrainDeps,
} from '../../src/services/worker/observer-queue-drain.js';
import { ObserverInputQueue, OBSERVER_QUEUE_WARN_BYTES, type ObserverQueueStats } from '../../src/shared/observer-input-queue.js';
import { LIVE_OBSERVER_MAX_AGE_MS, LIVE_OBSERVER_MAX_SESSION_MESSAGES } from '../../src/shared/observer-work-policy.js';
import { logger } from '../../src/utils/logger.js';

let dir: string;
let store: SessionStore;
let queue: ObserverInputQueue;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'observer-durable-'));
  store = new SessionStore(':memory:');
  queue = new ObserverInputQueue(join(dir, 'observer-queue'));
});
afterEach(() => {
  mock.restore();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** One worker lifetime over the same database and queue directory. */
function bootWorker() {
  const dbManager = {
    getSessionStore: () => store,
    getSessionById: (id: number) => store.getSessionById(id),
  } as any;
  const manager = new SessionManager(dbManager, undefined, queue);
  const started: number[] = [];
  setIngestContext({
    sessionManager: manager,
    dbManager,
    eventBroadcaster: { broadcastObservationQueued: () => {}, broadcastSummarizeQueued: () => {} } as any,
    ensureGeneratorRunning: async (sessionDbId: number) => { started.push(sessionDbId); },
  });
  const drainer = (overrides: Partial<ObserverQueueDrainDeps> = {}) => new ObserverQueueDrainer({
    queue,
    isLive: key => manager.isDurableInputLive(key),
    hasRoom: () => manager.hasBufferRoom(),
    captureEnabled: () => true,
    feed: feedObserverQueueEntry,
    // Entries are written "now"; a drain this far ahead treats them as settled hook handoffs.
    now: () => Date.now() + 60_000,
    ...overrides,
  });
  return { manager, started, drainer };
}

const tool = (toolUseId: string, contentSessionId = 'content-a') => ({
  contentSessionId, platformSource: 'claude', toolName: 'Read', cwd: '/workspace/project',
  toolInput: { file_path: `${toolUseId}.ts` }, toolResponse: `body of ${toolUseId}`, toolUseId,
});

function bufferedTools(manager: SessionManager, sessionDbId: number): string[] {
  return manager.getMessageBuffer().peekTypes(sessionDbId).map(message => message.tool_name ?? message.message_type);
}

async function ingestAll(ids: string[], contentSessionId = 'content-a'): Promise<number> {
  let sessionDbId = 0;
  for (const id of ids) {
    const result = await ingestObservation({ ...tool(id, contentSessionId), toolName: id });
    expect(result.ok).toBe(true);
    if (result.ok && 'sessionDbId' in result) sessionDbId = result.sessionDbId;
  }
  return sessionDbId;
}

describe('durable observer queue in the worker', () => {
  it('lets the event loop run while it feeds a long queue', async () => {
    const { drainer } = bootWorker();
    for (let i = 0; i < 40; i++) queue.write('observation', tool(`t${i}`, `content-${i}`), { enqueuedAtEpochMs: 1_000 + i });
    let turns = 0;
    let done = false;
    const count = () => { if (!done) { turns++; setImmediate(count); } };
    setImmediate(count);
    // feeding is synchronous work behind a promise, 5 ms each here
    const result = await drainer({ feed: async () => { Bun.sleepSync(5); return 'settled'; } }).drainOnce();
    done = true;
    expect(result.settled).toBe(40);
    expect(result.stats.files).toBe(0);
    expect(turns).toBeGreaterThan(5);
  });

  it('writes the input to disk before it is buffered', async () => {
    const { manager } = bootWorker();
    const queueObservation = manager.queueObservation.bind(manager);
    let fileExistedWhenBuffered = false;
    spyOn(manager, 'queueObservation').mockImplementation((id, data, at) => {
      fileExistedWhenBuffered = !!data.durableKey && queue.has(data.durableKey);
      return queueObservation(id, data, at);
    });
    const sessionDbId = await ingestAll(['Read']);
    expect(fileExistedWhenBuffered).toBe(true);
    expect((await queue.index())).toHaveLength(1);
    expect(bufferedTools(manager, sessionDbId)).toEqual(['Read']);
  });

  it('removes the file only once the batch result is stored, and signals that a provider works', async () => {
    const { manager } = bootWorker();
    const stored = mock(() => {});
    manager.setOnInputStored(stored);
    const sessionDbId = await ingestAll(['Read']);
    const [entry] = await queue.index();
    const claimed = manager.claimNextObservation(sessionDbId, () => true)!;
    expect(claimed.durableKey).toBe(entry.key);
    expect(queue.read(entry.key)!.inFlightSinceEpochMs).toBeGreaterThan(0);
    await manager.resetProcessingToPending(sessionDbId);
    expect(queue.has(entry.key)).toBe(true);
    expect(queue.read(entry.key)!.inFlightSinceEpochMs).toBeNull();
    manager.claimNextObservation(sessionDbId, () => true);
    await manager.confirmClaimedMessages(sessionDbId);
    expect(queue.has(entry.key)).toBe(false);
    expect(stored).toHaveBeenCalledTimes(1);
  });

  it('deletes the file of an input ingest skips on purpose', async () => {
    bootWorker();
    const written = queue.write('observation', { ...tool('x'), toolName: 'mem_search' });
    const result = await ingestObservation({ ...tool('x'), toolName: 'mem_search' }, { observerQueueKey: written.key });
    expect(result).toMatchObject({ status: 'skipped', reason: 'memory_retrieval' });
    expect(queue.has(written.key)).toBe(false);
  });

  it('survives a worker restart and is fed again oldest first', async () => {
    const first = bootWorker();
    const sessionDbId = await ingestAll(['A', 'B', 'C']);
    // Crash: the first worker's RAM buffer is gone, nothing was stored.
    expect(bufferedTools(first.manager, sessionDbId)).toEqual(['A', 'B', 'C']);

    const second = bootWorker();
    expect(bufferedTools(second.manager, sessionDbId)).toEqual([]);
    const result = await second.drainer().drainOnce();
    expect(result.fed).toBe(3);
    expect(bufferedTools(second.manager, sessionDbId)).toEqual(['A', 'B', 'C']);
    expect(second.started).toContain(sessionDbId);
  });

  it('keeps inputs on disk when the whole chain is exhausted, then drains them oldest first after recovery', async () => {
    const { manager, drainer } = bootWorker();
    const sessionDbId = await ingestAll(['A', 'B', 'C']);
    const session = manager.getSession(sessionDbId)!;
    await handleGeneratorExit(session, 'quota:observer_text', {
      sessionManager: manager, completionHandler: { finalizeSession: mock(async () => {}) } as any,
    });
    expect(manager.getMessageBuffer().getPendingCount(sessionDbId)).toBe(0);
    expect((await queue.index()).map(entry => entry.enqueuedAtEpochMs)).toHaveLength(3);

    // A provider works again: the drain re-feeds the same inputs, oldest first.
    await drainer().drainOnce();
    expect(bufferedTools(manager, sessionDbId)).toEqual(['A', 'B', 'C']);
  });

  it('no longer drops inputs past the age limit or the RAM caps', async () => {
    const { manager, drainer } = bootWorker();
    const ids = Array.from({ length: LIVE_OBSERVER_MAX_SESSION_MESSAGES + 5 }, (_, i) => `T${i}`);
    const sessionDbId = await ingestAll(ids);
    expect(manager.getMessageBuffer().getPendingCount(sessionDbId)).toBe(LIVE_OBSERVER_MAX_SESSION_MESSAGES);
    expect(await queue.index()).toHaveLength(ids.length);

    const now = Date.now();
    spyOn(Date, 'now').mockReturnValue(now + LIVE_OBSERVER_MAX_AGE_MS + 1);
    expect(manager.getMessageBuffer().getPendingCount(sessionDbId)).toBe(LIVE_OBSERVER_MAX_SESSION_MESSAGES);
    mock.restore();

    // Store five: room frees, and the overflow is fed in order.
    for (let i = 0; i < 5; i++) manager.claimNextObservation(sessionDbId, () => true);
    await manager.confirmClaimedMessages(sessionDbId);
    await drainer().drainOnce();
    const buffered = bufferedTools(manager, sessionDbId);
    expect(buffered).toHaveLength(LIVE_OBSERVER_MAX_SESSION_MESSAGES);
    expect(buffered.slice(-5)).toEqual(ids.slice(-5));
    expect(await queue.index()).toHaveLength(LIVE_OBSERVER_MAX_SESSION_MESSAGES);
  });

  it('D1: persists paid sends, counts a send in flight at a crash, and holds inputs whose budget is spent', async () => {
    const first = bootWorker();
    const sessionDbId = await ingestAll(['A', 'B']);
    const session = first.manager.getSession(sessionDbId)!;
    first.manager.claimNextObservation(sessionDbId, () => true);
    paidSendBudgetForClaimedBatch(session)!.recordPaidSend();
    const [a, b] = await queue.index();
    expect(queue.read(a.key)!.paidSends).toBe(1);
    // B is claimed when the worker crashes: its send may have gone out.
    await first.manager.resetProcessingToPending(sessionDbId);
    first.manager.claimNextObservation(sessionDbId, () => true);
    first.manager.claimNextObservation(sessionDbId, () => true);
    paidSendBudgetForClaimedBatch(session)!.recordPaidSend();
    expect(queue.read(a.key)!.paidSends).toBe(2);
    expect(queue.read(b.key)!.paidSends).toBe(2);

    const crashed = queue.write('observation', { ...tool('C'), toolName: 'C' });
    queue.markInFlight(crashed.key);
    queue.recordPaidSends(crashed.key, 1);
    queue.markInFlight(crashed.key);

    const second = bootWorker();
    const result = await second.drainer().drainOnce();
    expect(result.held).toBe(3);
    expect(queue.isHeld(a.key) && queue.isHeld(b.key) && queue.isHeld(crashed.key)).toBe(true);
    expect(bufferedTools(second.manager, sessionDbId)).toEqual([]);
  });

  it('D1: re-feeds an input with one paid send left, seeding its batch budget', async () => {
    const first = bootWorker();
    const sessionDbId = await ingestAll(['A']);
    const [entry] = await queue.index();
    first.manager.claimNextObservation(sessionDbId, () => true);
    // Crash while claimed: the claim mark still on disk counts as one send.
    const second = bootWorker();
    await second.drainer().drainOnce();
    const session = second.manager.getSession(sessionDbId)!;
    second.manager.claimNextObservation(sessionDbId, () => true);
    const budget = paidSendBudgetForClaimedBatch(session)!;
    expect(budget.spentPaidSends).toBe(1);
    expect(budget.hasRemainingPaidSend()).toBe(true);
    budget.recordPaidSend();
    expect(budget.hasRemainingPaidSend()).toBe(false);
    // Parking the spent batch holds its input.
    second.manager.parkBatchOnSpentPaidSendBudget(session);
    expect(await queue.index()).toHaveLength(0);
    expect(queue.isHeld(entry.key)).toBe(true);
  });

  it('D1: a re-delivered input keeps its recorded paid sends, and is held once they are spent', async () => {
    const { manager } = bootWorker();
    const sessionDbId = await ingestAll(['A']);
    const [entry] = await queue.index();
    await handleGeneratorExit(manager.getSession(sessionDbId)!, 'quota:observer_text', {
      sessionManager: manager, completionHandler: { finalizeSession: mock(async () => {}) } as any,
    });
    queue.recordPaidSends(entry.key, 1);
    // A transcript re-delivery of the same tool use: buffered with its budget seeded.
    await ingestObservation({ ...tool('A'), toolName: 'A' });
    expect(manager.getMessageBuffer().getPendingCount(sessionDbId)).toBe(1);
    manager.claimNextObservation(sessionDbId, () => true);
    expect(paidSendBudgetForClaimedBatch(manager.getSession(sessionDbId)!)!.spentPaidSends).toBe(1);

    await manager.resetProcessingToPending(sessionDbId);
    manager.discardBufferedWork(sessionDbId);
    queue.recordPaidSends(entry.key, 2);
    const again = await ingestObservation({ ...tool('A'), toolName: 'A' });
    expect(again).toMatchObject({ status: 'skipped', reason: 'held' });
    expect(queue.isHeld(entry.key)).toBe(true);
  });

  it('D1: a batch answered twice without anything storable is held, not deleted', async () => {
    const { manager } = bootWorker();
    const sessionDbId = await ingestAll(['A']);
    const [entry] = await queue.index();
    manager.claimNextObservation(sessionDbId, () => true);
    await manager.confirmClaimedMessages(sessionDbId, { hold: 'paid_send_budget_spent' });
    expect(queue.has(entry.key)).toBe(false);
    expect(queue.isHeld(entry.key)).toBe(true);
    // A re-delivery of a held input is not processed again.
    const again = await ingestObservation({ ...tool('A'), toolName: 'A' });
    expect(again).toMatchObject({ status: 'skipped', reason: 'held' });
  });

  it('D2: inputs queued when capture is turned off are held, and the drain sends nothing unasked', async () => {
    const { manager, drainer } = bootWorker();
    const sessionDbId = await ingestAll(['A']);
    await manager.clearPendingForSession(sessionDbId);
    expect(await queue.index()).toHaveLength(0);
    expect((await queue.stats()).heldFiles).toBe(1);

    const onDisk = queue.write('observation', { ...tool('B'), toolName: 'B' });
    const result = await drainer({ captureEnabled: () => false }).drainOnce();
    expect(result.fed).toBe(0);
    expect(queue.isHeld(onDisk.key)).toBe(true);
  });

  it('D3: holds a summary for an unknown session after the grace window, and deletes inputs of a deleted session', async () => {
    const { drainer } = bootWorker();
    const summary = queue.write('summarize', { contentSessionId: 'never-registered', platformSource: 'claude', lastAssistantMessage: 'done' });
    expect((await drainer().drainOnce()).held).toBe(0);
    expect(queue.has(summary.key)).toBe(true);
    await drainer({ now: () => Date.now() + 6 * 60_000 }).drainOnce();
    expect(queue.isHeld(summary.key)).toBe(true);
    expect(JSON.parse(await Bun.file(queue.heldPathFor(summary.key)).text()).heldReason).toBe('unknown_session');

    const summarizeOutcome = await ingestSummarize({ contentSessionId: 'never-registered', platformSource: 'claude', lastAssistantMessage: 'done' });
    expect(summarizeOutcome).toMatchObject({ status: 'skipped', reason: 'held' });
  });

  it('D4: drains globally oldest first and stops only the session that cannot take more', async () => {
    const fed: string[] = [];
    const writeAt = (session: string, id: string, at: number) =>
      queue.write('observation', { ...tool(id, session), toolName: id }, { enqueuedAtEpochMs: at });
    writeAt('A', 'a1', 1);
    writeAt('B', 'b1', 2);
    writeAt('A', 'a2', 3);
    writeAt('B', 'b2', 4);
    writeAt('A', 'a3', 5);
    const drainer = new ObserverQueueDrainer({
      queue,
      isLive: () => false,
      hasRoom: () => true,
      captureEnabled: () => true,
      now: () => Date.now(),
      feed: async entry => {
        fed.push(String(entry.payload.toolName));
        // Session A's buffer is full after its first input.
        return entry.payload.contentSessionId === 'A' && fed.filter(id => id.startsWith('a')).length > 1 ? 'blocked' : 'settled';
      },
    });
    await drainer.drainOnce();
    expect(fed).toEqual(['a1', 'b1', 'a2', 'b2']);
  });

  it('warns once above 1 GB and records the queue, held inputs included, in observer health', async () => {
    const warn = spyOn(logger, 'warn').mockImplementation(() => {});
    const recorded: ObserverQueueStats[] = [];
    const big: ObserverQueueStats = {
      files: 3, bytes: OBSERVER_QUEUE_WARN_BYTES, heldFiles: 2, heldBytes: 10,
      oldestEnqueuedAtEpochMs: 1, overWarnThreshold: true,
    };
    spyOn(queue, 'stats').mockResolvedValue(big);
    const drainer = new ObserverQueueDrainer({
      queue, isLive: () => false, hasRoom: () => true, feed: async () => 'settled',
      recordHealth: stats => { recorded.push(stats); },
    });
    await drainer.drainOnce();
    await drainer.drainOnce();
    const sizeWarnings = warn.mock.calls.filter(call => String(call[1]).includes('above 1 GB'));
    expect(sizeWarnings).toHaveLength(1);
    expect(recorded).toHaveLength(2);
    expect(recorded[0]).toMatchObject({ heldFiles: 2, heldBytes: 10, overWarnThreshold: true });
  });
});
