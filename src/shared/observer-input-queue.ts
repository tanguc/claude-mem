import { mkdir, readdir, readFile, rename, stat } from 'fs/promises';
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from 'fs';
import { join } from 'path';
import { writeJsonFileAtomic } from './atomic-json.js';
import { ensurePrivateDir, resolveDataDir } from './paths.js';
import { normalizePlatformSource } from './platform-source.js';
import { hookSpoolKeyFor, type HookSpoolPayloadByKind } from './hook-spool.js';
import { logger } from '../utils/logger.js';

/**
 * Durable queue of observer inputs (tool uses and summary requests waiting for
 * the observer LLM). One file per input, written before the input is processed
 * and removed only once its observation or summary is stored, or once ingest
 * deliberately skips it (privacy, exclusions, already processed, deleted
 * session). Every other way an input leaves the worker's RAM buffer (caps,
 * quota or auth outages, an exhausted fallback chain, session end, restart,
 * crash) leaves its file here, and the worker re-feeds it oldest-first once a
 * provider works again.
 *
 * Inputs that may already have been paid for twice (their batch spent its
 * paid-send budget) or that were queued while the user turned capture off are
 * moved to `held/`: kept, never sent again automatically. Moving a file from
 * `held/` back into the queue directory requeues it by hand.
 *
 * Layout follows the hook spool: the filename is a deterministic key, so a
 * re-delivered event overwrites (or finds) its own file; order lives in the
 * body (`enqueuedAtEpochMs`); writes are atomic. No size cap: a queue above
 * OBSERVER_QUEUE_WARN_BYTES is reported, never trimmed.
 */

export const OBSERVER_QUEUE_KINDS = ['observation', 'file_edit', 'summarize'] as const;
export type ObserverQueueKind = typeof OBSERVER_QUEUE_KINDS[number];

/** Warn (log + observer health) once the queue holds more than this. Nothing is deleted for size. */
export const OBSERVER_QUEUE_WARN_BYTES = 1024 ** 3;

/** Why an input was moved to held/. */
export type ObserverQueueHoldReason = 'paid_send_budget_spent' | 'observer_capture_disabled' | 'unknown_session';

export interface ObserverQueuePayload {
  contentSessionId: string;
  platformSource: string;
  [field: string]: unknown;
}

export interface ObserverQueueEntry {
  kind: ObserverQueueKind;
  key: string;
  payload: ObserverQueuePayload;
  enqueuedAtEpochMs: number;
  /** Paid sends of the batch that carried this input (paid-send-budget.ts), persisted across restarts. */
  paidSends: number;
  /** Set while a generator holds the input in a claimed batch; still set at boot means a send may have been in flight at a crash. */
  inFlightSinceEpochMs?: number | null;
  heldReason?: ObserverQueueHoldReason;
  heldAtEpochMs?: number;
}

/** What the drain needs to order entries, without holding every payload in memory. */
export interface ObserverQueueIndexEntry {
  key: string;
  kind: ObserverQueueKind;
  contentSessionId: string;
  platformSource: string;
  enqueuedAtEpochMs: number;
  bytes: number;
}

export interface ObserverQueueStats {
  files: number;
  bytes: number;
  heldFiles: number;
  heldBytes: number;
  oldestEnqueuedAtEpochMs: number | null;
  overWarnThreshold: boolean;
}

export type ObserverQueueWriteStatus = 'written' | 'exists' | 'held';

const KEY_PATTERN = /^(?:observation|file_edit|summarize)-[A-Za-z0-9_-]{1,200}$/;
const ENTRY_MODE = 0o600;
const HELD_DIRNAME = 'held';
const CORRUPT_DIRNAME = 'corrupt';

export function resolveObserverQueueDirectory(): string {
  return join(resolveDataDir(), 'state', 'observer-queue');
}

export function isObserverQueueKey(value: unknown): value is string {
  return typeof value === 'string' && KEY_PATTERN.test(value);
}

export function isObserverQueueKind(value: unknown): value is ObserverQueueKind {
  return OBSERVER_QUEUE_KINDS.includes(value as ObserverQueueKind);
}

/**
 * The input's key: kind plus the hook spool's deterministic key (session and
 * platform scoped tool_use_id, else a hash of the canonical payload).
 */
export function observerQueueKeyFor(kind: ObserverQueueKind, payload: ObserverQueuePayload): string {
  // Only the fields that identify the event: a hook and a transcript
  // re-delivery of one event differ in timing and telemetry fields.
  const identity = kind === 'summarize'
    ? pick(payload, ['contentSessionId', 'lastAssistantMessage', 'cwd'])
    : pick(payload, ['contentSessionId', 'toolName', 'toolInput', 'toolResponse', 'cwd', 'agentId', 'toolUseId']);
  const normalized = { ...identity, platformSource: normalizePlatformSource(payload.platformSource) };
  return `${kind}-${hookSpoolKeyFor(kind, normalized as unknown as HookSpoolPayloadByKind[typeof kind])}`;
}

function pick(payload: ObserverQueuePayload, fields: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(fields.filter(field => payload[field] !== undefined).map(field => [field, payload[field]]));
}

function parseEntry(raw: string, key: string): ObserverQueueEntry | { corruptReason: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { corruptReason: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
  if (parsed === null || typeof parsed !== 'object') return { corruptReason: 'not an object' };
  const candidate = parsed as Partial<ObserverQueueEntry>;
  if (!isObserverQueueKind(candidate.kind)) return { corruptReason: `unknown kind ${JSON.stringify(candidate.kind)}` };
  if (typeof candidate.enqueuedAtEpochMs !== 'number' || !Number.isFinite(candidate.enqueuedAtEpochMs)) {
    return { corruptReason: 'missing enqueuedAtEpochMs' };
  }
  const payload = candidate.payload as ObserverQueuePayload | undefined;
  if (!payload || typeof payload !== 'object' || typeof payload.contentSessionId !== 'string' || !payload.contentSessionId) {
    return { corruptReason: 'payload missing contentSessionId' };
  }
  return {
    kind: candidate.kind,
    key,
    payload: { ...payload, platformSource: normalizePlatformSource(payload.platformSource) },
    enqueuedAtEpochMs: candidate.enqueuedAtEpochMs,
    paidSends: typeof candidate.paidSends === 'number' && Number.isFinite(candidate.paidSends) ? candidate.paidSends : 0,
    inFlightSinceEpochMs: typeof candidate.inFlightSinceEpochMs === 'number' ? candidate.inFlightSinceEpochMs : null,
    ...(candidate.heldReason ? { heldReason: candidate.heldReason } : {}),
    ...(typeof candidate.heldAtEpochMs === 'number' ? { heldAtEpochMs: candidate.heldAtEpochMs } : {}),
  };
}

function serialize(entry: ObserverQueueEntry): Record<string, unknown> {
  const { key: _key, ...body } = entry;
  return body;
}

// Monotonic per process, so two inputs captured in the same millisecond keep their order.
let lastEnqueuedAtEpochMs = 0;
function monotonicNowEpochMs(): number {
  lastEnqueuedAtEpochMs = Math.max(Date.now(), lastEnqueuedAtEpochMs + 1);
  return lastEnqueuedAtEpochMs;
}

export class ObserverInputQueue {
  /** Parsed metadata by filename. A file's session and time never change, so each file is read once. */
  private readonly indexCache = new Map<string, ObserverQueueIndexEntry>();

  constructor(readonly directory: string = resolveObserverQueueDirectory()) {}

  get heldDirectory(): string {
    return join(this.directory, HELD_DIRNAME);
  }

  get corruptDirectory(): string {
    return join(this.directory, CORRUPT_DIRNAME);
  }

  pathFor(key: string): string {
    return join(this.directory, `${key}.json`);
  }

  heldPathFor(key: string): string {
    return join(this.heldDirectory, `${key}.json`);
  }

  /**
   * Write an input before it is processed. An input already queued keeps its
   * file (and its original time and paid-send count); a held input is not
   * queued again. Throws when the disk refuses the write.
   */
  write(
    kind: ObserverQueueKind,
    payload: ObserverQueuePayload,
    options: { key?: string; enqueuedAtEpochMs?: number } = {},
  ): { key: string; status: ObserverQueueWriteStatus } {
    const normalized = { ...payload, platformSource: normalizePlatformSource(payload.platformSource) };
    const key = isObserverQueueKey(options.key) ? options.key : observerQueueKeyFor(kind, normalized);
    if (existsSync(this.heldPathFor(key))) return { key, status: 'held' };
    if (existsSync(this.pathFor(key))) return { key, status: 'exists' };
    ensurePrivateDir(this.directory);
    const entry: ObserverQueueEntry = {
      kind,
      key,
      payload: stripUndefined(normalized),
      enqueuedAtEpochMs: options.enqueuedAtEpochMs ?? monotonicNowEpochMs(),
      paidSends: 0,
      inFlightSinceEpochMs: null,
    };
    writeJsonFileAtomic(this.pathFor(key), serialize(entry), { mode: ENTRY_MODE });
    return { key, status: 'written' };
  }

  has(key: string): boolean {
    return existsSync(this.pathFor(key));
  }

  isHeld(key: string): boolean {
    return existsSync(this.heldPathFor(key));
  }

  read(key: string): ObserverQueueEntry | null {
    let raw: string;
    try {
      raw = readFileSync(this.pathFor(key), 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn('QUEUE', 'Could not read a queued observer input; will retry', { key },
          error instanceof Error ? error : new Error(String(error)));
      }
      return null;
    }
    const parsed = parseEntry(raw, key);
    if ('corruptReason' in parsed) {
      void this.quarantine(key, parsed.corruptReason);
      return null;
    }
    return parsed;
  }

  /** True when at least one input is queued (held inputs don't count). */
  hasEntries(): boolean {
    try {
      return readdirSync(this.directory).some(isEntryFilename);
    } catch {
      return false;
    }
  }

  /** Remove an input whose result is stored or that ingest deliberately skipped. True when the file is gone. */
  remove(key: string): boolean {
    try {
      unlinkSync(this.pathFor(key));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      logger.warn('QUEUE', 'Could not remove a stored observer input; it may be fed again', { key },
        error instanceof Error ? error : new Error(String(error)));
      return false;
    }
  }

  /** Move an input to held/: kept on disk, never sent again automatically. */
  hold(key: string, reason: ObserverQueueHoldReason): boolean {
    const entry = this.read(key);
    if (!entry) return false;
    try {
      ensurePrivateDir(this.heldDirectory);
      writeJsonFileAtomic(this.heldPathFor(key), serialize({ ...entry, heldReason: reason, heldAtEpochMs: Date.now() }), { mode: ENTRY_MODE });
    } catch (error) {
      logger.error('QUEUE', 'Could not move an observer input to held/; it stays queued', { key, reason },
        error instanceof Error ? error : new Error(String(error)));
      return false;
    }
    this.remove(key);
    logger.warn('QUEUE', 'Observer input held: kept on disk, not sent again automatically', {
      key, reason, kind: entry.kind, heldDirectory: this.heldDirectory,
    });
    return true;
  }

  /**
   * Put held inputs back in the queue with a fresh paid-send count, for an owner
   * who decided a resend is worth it (nothing does this automatically). Only
   * `reason` when given. An input queued again meanwhile keeps its queued file
   * and loses the held copy. Unreadable held files are left alone.
   */
  releaseHeld(reason?: ObserverQueueHoldReason): { released: number; skipped: number } {
    let filenames: string[];
    try {
      filenames = readdirSync(this.heldDirectory).filter(isEntryFilename);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { released: 0, skipped: 0 };
      throw error;
    }
    let released = 0;
    let skipped = 0;
    for (const filename of filenames) {
      const key = filename.slice(0, -'.json'.length);
      const heldPath = this.heldPathFor(key);
      let entry: ObserverQueueEntry;
      try {
        const parsed = parseEntry(readFileSync(heldPath, 'utf-8'), key);
        if ('corruptReason' in parsed) { skipped++; continue; }
        entry = parsed;
      } catch {
        skipped++;
        continue;
      }
      if (reason && entry.heldReason !== reason) { skipped++; continue; }
      try {
        if (!existsSync(this.pathFor(key))) {
          ensurePrivateDir(this.directory);
          const { heldReason: _reason, heldAtEpochMs: _heldAt, ...queued } = entry;
          writeJsonFileAtomic(this.pathFor(key), serialize({ ...queued, paidSends: 0, inFlightSinceEpochMs: null }), { mode: ENTRY_MODE });
        }
        unlinkSync(heldPath);
        released++;
      } catch (error) {
        logger.error('QUEUE', 'Could not release a held observer input', { key },
          error instanceof Error ? error : new Error(String(error)));
        skipped++;
      }
    }
    if (released > 0) logger.info('QUEUE', 'Released held observer inputs back to the queue', { released, skipped, reason: reason ?? 'any' });
    return { released, skipped };
  }

  /** Mark the input as part of a claimed batch (a send may follow). */
  markInFlight(key: string): void {
    this.update(key, entry => entry.inFlightSinceEpochMs ? null : { ...entry, inFlightSinceEpochMs: Date.now() });
  }

  /** The claim ended without a recorded send (released, dropped from RAM). */
  clearInFlight(key: string): void {
    this.update(key, entry => entry.inFlightSinceEpochMs ? { ...entry, inFlightSinceEpochMs: null } : null);
  }

  /** Persist the batch's paid sends so far; the send is settled, so the in-flight mark goes. */
  recordPaidSends(key: string, paidSends: number): void {
    this.update(key, entry => ({ ...entry, paidSends: Math.max(entry.paidSends, paidSends), inFlightSinceEpochMs: null }));
  }

  /** Read-modify-write one entry; `mutate` returns null for no change. */
  update(key: string, mutate: (entry: ObserverQueueEntry) => ObserverQueueEntry | null): ObserverQueueEntry | null {
    const entry = this.read(key);
    if (!entry) return null;
    const next = mutate(entry);
    if (!next) return entry;
    try {
      writeJsonFileAtomic(this.pathFor(key), serialize(next), { mode: ENTRY_MODE });
    } catch (error) {
      logger.error('QUEUE', 'Could not update a queued observer input', { key },
        error instanceof Error ? error : new Error(String(error)));
      return entry;
    }
    return next;
  }

  /**
   * Queued (not held) inputs, oldest first. Reads only files it has not seen,
   * since a drain follows every stored result and the queue can hold
   * thousands; the payloads themselves are read on demand.
   */
  async index(): Promise<ObserverQueueIndexEntry[]> {
    let filenames: string[];
    try {
      filenames = (await readdir(this.directory)).filter(isEntryFilename);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        logger.warn('QUEUE', 'Could not list queued observer inputs', { directory: this.directory },
          error instanceof Error ? error : new Error(String(error)));
      }
      this.indexCache.clear();
      return [];
    }
    const present = new Set(filenames);
    for (const filename of this.indexCache.keys()) if (!present.has(filename)) this.indexCache.delete(filename);

    const entries: ObserverQueueIndexEntry[] = [];
    for (const filename of filenames) {
      const cached = this.indexCache.get(filename);
      if (cached) {
        entries.push(cached);
        continue;
      }
      const path = join(this.directory, filename);
      const key = filename.slice(0, -'.json'.length);
      let raw: string;
      try {
        raw = await readFile(path, 'utf-8');
      } catch {
        continue;
      }
      const parsed = parseEntry(raw, key);
      if ('corruptReason' in parsed) {
        await this.quarantine(key, parsed.corruptReason);
        continue;
      }
      const entry: ObserverQueueIndexEntry = {
        key,
        kind: parsed.kind,
        contentSessionId: parsed.payload.contentSessionId,
        platformSource: parsed.payload.platformSource,
        enqueuedAtEpochMs: parsed.enqueuedAtEpochMs,
        bytes: Buffer.byteLength(raw),
      };
      this.indexCache.set(filename, entry);
      entries.push(entry);
    }
    return entries.sort((a, b) => a.enqueuedAtEpochMs - b.enqueuedAtEpochMs || a.key.localeCompare(b.key));
  }

  /** Counts and sizes of the queue and of held/, for the warning and observer health. */
  async stats(index?: ObserverQueueIndexEntry[]): Promise<ObserverQueueStats> {
    const queued = index ?? await this.index();
    let held: string[] = [];
    try {
      held = (await readdir(this.heldDirectory)).filter(isEntryFilename);
    } catch { /* no held inputs */ }
    let heldBytes = 0;
    for (const filename of held) {
      try {
        heldBytes += (await stat(join(this.heldDirectory, filename))).size;
      } catch { /* moved away meanwhile */ }
    }
    const bytes = queued.reduce((total, entry) => total + entry.bytes, 0);
    return {
      files: queued.length,
      bytes,
      heldFiles: held.length,
      heldBytes,
      oldestEnqueuedAtEpochMs: queued[0]?.enqueuedAtEpochMs ?? null,
      overWarnThreshold: bytes + heldBytes > OBSERVER_QUEUE_WARN_BYTES,
    };
  }

  /** Size in bytes of one queued file, 0 when absent. */
  sizeOf(key: string): number {
    try {
      return statSync(this.pathFor(key)).size;
    } catch {
      return 0;
    }
  }

  /** Move an input nobody can process to corrupt/. */
  async quarantine(key: string, reason: string): Promise<void> {
    try {
      await mkdir(this.corruptDirectory, { recursive: true });
      await rename(this.pathFor(key), join(this.corruptDirectory, `${key}.json`));
      logger.error('QUEUE', 'Quarantined a corrupt queued observer input', { key, reason, corruptDirectory: this.corruptDirectory });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      logger.error('QUEUE', 'Corrupt queued observer input could not be quarantined; leaving it in place', { key, reason },
        error instanceof Error ? error : new Error(String(error)));
    }
  }
}

function isEntryFilename(filename: string): boolean {
  return filename.endsWith('.json') && KEY_PATTERN.test(filename.slice(0, -'.json'.length));
}

function stripUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T;
}

/** Remove a key's leftover live file when its held copy exists (a crash between the held write and the unlink). */
export function removeIfHeld(queue: ObserverInputQueue, key: string): boolean {
  if (!queue.isHeld(key)) return false;
  if (queue.has(key)) queue.remove(key);
  return true;
}
