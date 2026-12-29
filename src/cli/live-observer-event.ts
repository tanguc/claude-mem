import { workerHttpRequest, getWorkerHost, recordLostObserverInput } from '../shared/worker-utils.js';
import { loadFromFileOnce } from '../shared/hook-settings.js';
import { remoteHookSpoolReceipt, type HookSpoolEntry } from '../shared/hook-spool.js';
import { remoteHookSpoolToken, usesRemoteHookSpool } from '../shared/hook-spool-remote.js';
import { postRemoteSpoolEntry } from './remote-spool-post.js';
import { logger } from '../utils/logger.js';
import { HOOK_TIMEOUTS } from '../shared/hook-constants.js';
import { deliverLiveObserverHandoff, LIVE_OBSERVER_HANDOFF_TIMEOUT_MS } from '../shared/live-observer-handoff.js';
import { ObserverInputQueue, type ObserverQueuePayload } from '../shared/observer-input-queue.js';

/**
 * One live handoff. The input is first written to this machine's durable
 * observer queue, so a failed handoff leaves it on disk instead of losing it:
 * a local worker drains that queue itself, and for a remote worker the
 * upload-spool child resends it (spool-hook-event.ts).
 */
export { LIVE_OBSERVER_HANDOFF_TIMEOUT_MS };
const handoffs = new Set<Promise<void>>();

/**
 * CLAUDE_MEM_HOOK_HANDOFF_TIMEOUT_MS as a whole number of milliseconds, else the 250 ms default. The hook waits for
 * the handoff before it exits (hook-command.ts settleHookSpoolNudges), so the value is added to the hook's own time.
 * The ceiling is HOOK_TIMEOUTS.SESSION_INIT_REQUEST_MAX (14000), the same one CLAUDE_MEM_SESSION_INIT_TIMEOUT_MS
 * has: it keeps a process-exit margin under Claude Code's 15 s hook timeout, the shortest any claude-mem hook has.
 * A larger value is cut to it, with a warning, instead of holding the hook past that timeout.
 */
export function parseHandoffTimeoutMs(raw: string | undefined): number {
  const text = String(raw ?? '').trim();
  if (!/^\d+$/.test(text) || Number(text) <= 0) return LIVE_OBSERVER_HANDOFF_TIMEOUT_MS;
  const parsed = Number(text);
  if (parsed > HOOK_TIMEOUTS.SESSION_INIT_REQUEST_MAX) {
    logger.warn('HOOK', 'CLAUDE_MEM_HOOK_HANDOFF_TIMEOUT_MS is above its maximum; using the maximum', {
      value: parsed, maximum: HOOK_TIMEOUTS.SESSION_INIT_REQUEST_MAX,
    });
    return HOOK_TIMEOUTS.SESSION_INIT_REQUEST_MAX;
  }
  return parsed;
}

/**
 * Write-before-process on the hook side: the input goes to the durable queue
 * before the worker is asked to take it. With a remote worker the file is an
 * outbox: it goes once the worker acknowledges the input. Returns the key, or
 * undefined.
 */
export function queueLiveObserverInput(entry: HookSpoolEntry, queue: ObserverInputQueue = new ObserverInputQueue()): string | undefined {
  if (entry.kind !== 'observation' && entry.kind !== 'file_edit' && entry.kind !== 'summarize') return undefined;
  try {
    const { key, status } = queue.write(entry.kind, entry.payload as unknown as ObserverQueuePayload,
      { enqueuedAtEpochMs: entry.enqueuedAtEpochMs });
    // A held key is still sent: the worker skips a held input by its key.
    return key;
  } catch (error) {
    logger.warn('HOOK', 'Could not write the observer input to the durable queue; handing it off without a disk copy', {
      kind: entry.kind,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

export function sendLiveObserverEvent(entry: HookSpoolEntry, observerQueueKey?: string): string {
  const receipt = remoteHookSpoolReceipt(entry);
  const handoff = deliver(entry, observerQueueKey).catch(async () => {
    // An ambiguous handoff is never resent from here: the worker may already
    // have it. With a queue file, the worker's drain finds it either way.
    if (observerQueueKey) {
      logger.warn('HOOK', 'Live observer handoff unavailable; the input stays queued on disk for the worker', { kind: entry.kind });
    } else {
      logger.warn('HOOK', 'Live observer handoff unavailable; skipped event', { kind: entry.kind });
      await recordLostObserverInput();
    }
  });
  handoffs.add(handoff);
  void handoff.finally(() => handoffs.delete(handoff));
  return receipt;
}

export async function settleLiveObserverEvents(): Promise<void> {
  await Promise.all([...handoffs]);
}

async function deliver(entry: HookSpoolEntry, observerQueueKey?: string): Promise<void> {
  const settings = loadFromFileOnce();
  const handoffTimeoutMs = parseHandoffTimeoutMs(
    process.env.CLAUDE_MEM_HOOK_HANDOFF_TIMEOUT_MS ?? settings.CLAUDE_MEM_HOOK_HANDOFF_TIMEOUT_MS,
  );
  let path: string;
  let body: unknown;
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (usesRemoteHookSpool(getWorkerHost(), settings.CLAUDE_MEM_HOOK_SPOOL_TRANSPORT, settings.CLAUDE_MEM_WORKER_URL)) {
    const token = remoteHookSpoolToken(settings.CLAUDE_MEM_WORKER_INGEST_TOKEN);
    if (!token) throw new Error('CLAUDE_MEM_WORKER_INGEST_TOKEN is not set');
    const outcome = await postRemoteSpoolEntry(entry, token, handoffTimeoutMs);
    if (observerQueueKey) {
      const queue = new ObserverInputQueue();
      if (outcome === 'accepted') queue.remove(observerQueueKey);
      else await queue.quarantine(observerQueueKey, 'rejected by the remote worker');
    }
    return;
  }
  if (entry.kind === 'observation' || entry.kind === 'file_edit') {
    path = '/api/sessions/observations';
    // The route reads only the snake_case tool fields. Sending the camelCase
    // copies too would double a large result past the worker's 5mb JSON cap.
    const { toolName, nativeToolName, toolInput, toolResponse, ...rest } = entry.payload;
    body = { ...rest, tool_name: toolName, native_tool_name: nativeToolName, tool_input: toolInput, tool_response: toolResponse,
      enqueuedAtEpochMs: entry.enqueuedAtEpochMs, ...(observerQueueKey ? { observerQueueKey } : {}) };
  } else if (entry.kind === 'summarize') {
    path = '/api/sessions/summarize';
    const { lastAssistantMessage, ...rest } = entry.payload;
    body = { ...rest, last_assistant_message: lastAssistantMessage,
      enqueuedAtEpochMs: entry.enqueuedAtEpochMs, ...(observerQueueKey ? { observerQueueKey } : {}) };
  } else {
    throw new Error(`Not a live observer event: ${entry.kind}`);
  }
  await deliverLiveObserverHandoff(timeoutMs => workerHttpRequest(path, { method: 'POST', headers,
    body: JSON.stringify(body), timeoutMs, idleTimeoutMs: timeoutMs }), handoffTimeoutMs);
}
