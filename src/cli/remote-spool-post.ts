import { workerHttpRequest } from '../shared/worker-utils.js';
import { remoteHookSpoolReceipt, type HookSpoolEntry } from '../shared/hook-spool.js';
import { REMOTE_SPOOL_PROTOCOL_VERSION } from '../shared/hook-spool-remote.js';
import { logger } from '../utils/logger.js';

/**
 * Sends one event to a remote worker. 'accepted' only when the worker names
 * this exact event in its acknowledgement; 'rejected' when it can never take
 * it (malformed or too large). Anything else throws, and the caller keeps its
 * copy. Sending the same event again is safe: the worker knows its receipt.
 */
export async function postRemoteSpoolEntry(entry: HookSpoolEntry, token: string, timeoutMs: number): Promise<'accepted' | 'rejected'> {
  const response = await workerHttpRequest('/api/spool/ingest', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ protocolVersion: REMOTE_SPOOL_PROTOCOL_VERSION, entry }),
    timeoutMs,
    idleTimeoutMs: timeoutMs,
  });
  if (!response.ok) {
    let rejection: unknown;
    try { rejection = await response.json(); } catch {}
    if (response.status === 413 || (response.status === 400 && rejection !== null
      && typeof rejection === 'object' && (rejection as Record<string, unknown>).code === 'INVALID_SPOOL_ENTRY')) {
      logger.error('HOOK', 'Remote worker rejected a capture event; preserving it in corrupt/ and continuing', { status: response.status });
      return 'rejected';
    }
    throw new Error(`Remote spool ingestion returned HTTP ${response.status}`);
  }
  const ack: unknown = await response.json();
  if (ack === null || typeof ack !== 'object'
    || (ack as Record<string, unknown>).protocolVersion !== REMOTE_SPOOL_PROTOCOL_VERSION
    || (ack as Record<string, unknown>).status !== 'accepted'
    || (ack as Record<string, unknown>).receipt !== remoteHookSpoolReceipt(entry)) {
    throw new Error('Remote worker did not acknowledge the exact spool event');
  }
  return 'accepted';
}
