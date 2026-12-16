/**
 * The LLM call ledger: one metadata row per outbound LLM request claude-mem
 * makes itself (observer, summaries, field condensation, wrap-ups, My Work,
 * knowledge corpora), so the owner can see what its own traffic is: which
 * model, which endpoint or fallback hop served it, what for, the tokens the
 * provider reported, how long it took and how it failed.
 *
 * Metadata only. No prompt, no answer, no key, no URL is ever recorded.
 *
 * The call sites only describe a request (startLlmCall) and say how it ended
 * (ok / fail). Where the row goes is a sink the worker installs once its
 * database is open (DatabaseManager); with no sink, recording is a no-op, so
 * CLI paths and tests that never open the worker database pay nothing.
 * Recording never throws into a request and never awaits anything.
 */

import { logger } from '../../utils/logger.js';
import { isClassified } from './provider-errors.js';

/**
 * What a request was for. The observer labels (ObserverRequestLabel.kind)
 * map one to one; `observer` is the Claude SDK conversation, where init,
 * observation and summary turns share one stream and are not told apart.
 */
export type LlmCallPurpose =
  | 'init'
  | 'observation'
  | 'summary'
  | 'field_compression'
  | 'telegram_wrapup'
  | 'observer'
  | 'work_view_refresh'
  | 'work_view_copy'
  | 'knowledge'
  | 'other';

/**
 * How a request ended. `ok` is a usable HTTP answer; every other value is an
 * error class (rate_limited: 429 or a rate-limit refusal; quota_exhausted:
 * spent allowance or 402; auth: 401/403 or a missing credential; unavailable:
 * network failure, idle timeout, 5xx; aborted: cancelled by our own signal or
 * deadline; other: any other refusal, such as a 400 or an unreadable reply).
 */
export type LlmCallOutcome = 'ok' | 'rate_limited' | 'quota_exhausted' | 'auth' | 'unavailable' | 'aborted' | 'other';

export interface LlmCallRecord {
  /** When the request was sent, epoch milliseconds. */
  occurredAtEpoch: number;
  /** openai-compatible | openrouter | gemini | claude */
  provider: string;
  /** `primary`, or the CLAUDE_MEM_OBSERVER_FALLBACKS entry name that served it. */
  endpoint: string;
  /** The model id as sent, or null when unknown. */
  model: string | null;
  purpose: LlmCallPurpose;
  outcome: LlmCallOutcome;
  /** The classifier's kind or code for an error (e.g. `transient`, `context_overflow`), else null. */
  errorKind: string | null;
  httpStatus: number | null;
  /** The whole prompt as the provider counted it, cache reads included. Null when not reported. */
  inputTokens: number | null;
  outputTokens: number | null;
  /** The part of inputTokens served from the prompt cache. Null when not reported. */
  cacheReadTokens: number | null;
  /** Send to end of reply. Null when unknown. */
  latencyMs: number | null;
}

/** Who a request is, set once by the call site. */
export interface LlmCallTag {
  provider: string;
  endpoint?: string | null;
  model?: string | null;
  purpose?: LlmCallPurpose | null;
}

export interface LlmCallTokens {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
}

export type LlmCallSink = (record: LlmCallRecord) => void;

let sink: LlmCallSink | null = null;
let sinkFailureLogged = false;

/** Install (or with null, remove) where rows go. The worker sets it after its database opens. */
export function setLlmCallSink(next: LlmCallSink | null): void {
  sink = next;
  sinkFailureLogged = false;
}

/** How often, at most, the store sink prunes rows past retention. */
export const LLM_CALL_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/**
 * The worker's sink: insert the row, and on the first row and then at most
 * once an hour prune one bounded batch of rows past retention. Pruning on
 * write keeps it free when nothing is recorded and needs no timer.
 */
export function storeLlmCallSink(
  store: { recordLlmCall(record: LlmCallRecord): void; pruneLlmCalls(nowMs?: number): number },
  now: () => number = Date.now,
): LlmCallSink {
  let nextPruneAt = 0;
  return record => {
    store.recordLlmCall(record);
    const current = now();
    if (current < nextPruneAt) return;
    nextPruneAt = current + LLM_CALL_PRUNE_INTERVAL_MS;
    try {
      store.pruneLlmCalls(current);
    } catch (error) {
      logger.debug('DB', 'LLM call ledger prune failed; retried in an hour', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  };
}

/** Hand one row to the sink. Never throws; a failing sink is logged once per install. */
export function recordLlmCall(record: LlmCallRecord): void {
  const current = sink;
  if (!current) return;
  try {
    current(record);
  } catch (error) {
    if (sinkFailureLogged) return;
    sinkFailureLogged = true;
    logger.warn('DB', 'LLM call ledger could not record a request; further failures are not logged', {
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/** One request in flight. The first of ok/fail records it; later calls are ignored. */
export interface LlmCallTimer {
  ok(status: number | null, usage?: unknown): void;
  fail(error: unknown, status?: number | null, signal?: AbortSignal | null): void;
  /** A refusal the call site resends past (a 400 naming a field): recorded as `other` with its status. */
  refused(status: number, errorKind: string): void;
}

const EMPTY_TOKENS: LlmCallTokens = { inputTokens: null, outputTokens: null, cacheReadTokens: null };

export function startLlmCall(tag: LlmCallTag, now: () => number = Date.now): LlmCallTimer {
  const startedAt = now();
  let done = false;
  const finish = (fields: Pick<LlmCallRecord, 'outcome' | 'errorKind' | 'httpStatus'> & LlmCallTokens): void => {
    if (done) return;
    done = true;
    recordLlmCall({
      occurredAtEpoch: startedAt,
      provider: tag.provider,
      endpoint: tag.endpoint || 'primary',
      model: tag.model || null,
      purpose: tag.purpose || 'other',
      latencyMs: Math.max(0, now() - startedAt),
      ...fields,
    });
  };
  return {
    ok(status, usage) {
      finish({ outcome: 'ok', errorKind: null, httpStatus: status ?? null, ...tokensFromUsage(usage) });
    },
    fail(error, status, signal) {
      const classified = classifyLlmCallError(error, status ?? null, signal?.aborted === true);
      finish({ ...classified, httpStatus: status ?? null, ...EMPTY_TOKENS });
    },
    refused(status, errorKind) {
      finish({ outcome: outcomeForStatus(status), errorKind, httpStatus: status, ...EMPTY_TOKENS });
    },
  };
}

/** The error class of a bare HTTP status. */
export function outcomeForStatus(status: number | null): LlmCallOutcome {
  if (status === null) return 'unavailable';
  if (status === 429) return 'rate_limited';
  if (status === 402) return 'quota_exhausted';
  if (status === 401 || status === 403) return 'auth';
  if (status === 408 || status >= 500) return 'unavailable';
  return 'other';
}

function outcomeForKind(kind: string): LlmCallOutcome | null {
  switch (kind) {
    case 'rate_limit': return 'rate_limited';
    case 'quota_exhausted': return 'quota_exhausted';
    case 'auth_invalid':
    case 'setup_required': return 'auth';
    case 'transient': return 'unavailable';
    default: return null;
  }
}

/**
 * The outcome of a failed request. Our own abort wins (the request was
 * cancelled, not refused); then a classified provider error's kind; then the
 * HTTP status; an unclassified error with no status is a transport failure.
 */
export function classifyLlmCallError(
  error: unknown,
  status: number | null,
  aborted: boolean,
): Pick<LlmCallRecord, 'outcome' | 'errorKind'> {
  if (aborted) return { outcome: 'aborted', errorKind: errorName(error) };
  if (isClassified(error)) {
    const kindOutcome = outcomeForKind(String(error.kind));
    const outcome = kindOutcome ?? (status !== null ? outcomeForStatus(status) : 'other');
    return { outcome, errorKind: shortText(error.code ?? String(error.kind)) };
  }
  if (status !== null) return { outcome: outcomeForStatus(status), errorKind: errorName(error) };
  return { outcome: isAbortLike(error) ? 'aborted' : 'unavailable', errorKind: errorName(error) };
}

function isAbortLike(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

function errorName(error: unknown): string | null {
  if (error instanceof Error) return shortText(error.name || 'Error');
  return error === undefined || error === null ? null : 'unknown';
}

function shortText(value: string): string {
  return value.length > 64 ? value.slice(0, 64) : value;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
}

function sumCounts(...values: Array<number | null>): number | null {
  const present = values.filter((value): value is number => value !== null);
  return present.length ? present.reduce((total, value) => total + value, 0) : null;
}

/**
 * Token counts from a usage block, whichever shape the provider used:
 *  - OpenAI-shaped: prompt_tokens / completion_tokens, cache reads in
 *    prompt_tokens_details.cached_tokens (prompt_tokens already includes them);
 *  - Anthropic-shaped: input_tokens / output_tokens with cache writes and
 *    reads reported apart, folded into the input so it is the whole prompt;
 *  - Gemini usageMetadata: promptTokenCount, candidates + thoughts as output,
 *    cachedContentTokenCount.
 * A count the provider did not report stays null, never estimated.
 */
export function tokensFromUsage(usage: unknown): LlmCallTokens {
  if (!usage || typeof usage !== 'object') return { ...EMPTY_TOKENS };
  const u = usage as Record<string, unknown>;

  if ('promptTokenCount' in u || 'candidatesTokenCount' in u) {
    const candidates = count(u.candidatesTokenCount);
    const thoughts = count(u.thoughtsTokenCount);
    return {
      inputTokens: count(u.promptTokenCount),
      outputTokens: sumCounts(candidates, thoughts),
      cacheReadTokens: count(u.cachedContentTokenCount),
    };
  }

  if ('prompt_tokens' in u || 'completion_tokens' in u) {
    const details = u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object'
      ? u.prompt_tokens_details as Record<string, unknown>
      : {};
    return {
      inputTokens: count(u.prompt_tokens),
      outputTokens: count(u.completion_tokens),
      cacheReadTokens: count(details.cached_tokens) ?? count(u.cache_read_input_tokens),
    };
  }

  if ('input_tokens' in u || 'output_tokens' in u) {
    const fresh = count(u.input_tokens);
    const cacheWrite = count(u.cache_creation_input_tokens);
    const cacheRead = count(u.cache_read_input_tokens);
    return {
      inputTokens: fresh === null ? null : sumCounts(fresh, cacheWrite, cacheRead),
      outputTokens: count(u.output_tokens),
      cacheReadTokens: cacheRead,
    };
  }

  return { ...EMPTY_TOKENS };
}

/**
 * Record a plain (non-streamed) fetch exchange. A refused status is recorded
 * at once; a usable answer's usage is read from a clone in the background, so
 * the caller's own read of the body is neither delayed nor consumed.
 */
export function recordFetchResponse(
  timer: LlmCallTimer,
  response: Response,
  usageOf: (body: any) => unknown = body => body?.usage,
): void {
  // No sink, no row: skip the clone too.
  if (!sink) return;
  try {
    if (!response.ok) {
      timer.fail(new Error(`HTTP ${response.status}`), response.status);
      return;
    }
    let copy: { json(): Promise<unknown> };
    try {
      copy = response.clone();
    } catch {
      timer.ok(response.status);
      return;
    }
    copy.json().then(
      body => timer.ok(response.status, usageOf(body)),
      () => timer.ok(response.status),
    );
  } catch {
    // never into the call path
  }
}

/**
 * A fetch that records one ledger row per call, for plain (non-streamed) JSON
 * chat-completion call sites. The tag names the model; the request itself is
 * never read.
 */
export function ledgerFetch(tag: LlmCallTag, fetchImpl: typeof fetch = fetch): typeof fetch {
  const wrapped = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const call = startLlmCall(tag);
    let response: Response;
    try {
      response = await fetchImpl(input, init) as Response;
    } catch (error) {
      call.fail(error, null, init?.signal ?? null);
      throw error;
    }
    recordFetchResponse(call, response);
    return response;
  };
  return wrapped as typeof fetch;
}

/**
 * One Claude Agent SDK turn, recorded from its `result` message. The SDK runs
 * Claude Code as a subprocess, so the HTTP requests themselves are not ours to
 * see: a turn is the finest grain (an observer turn has no tools, so it is one
 * request). The result carries the turn's finalized usage and its API time.
 */
export function recordClaudeSdkResult(
  tag: LlmCallTag,
  result: { subtype?: unknown; is_error?: unknown; usage?: unknown; duration_api_ms?: unknown },
  now: () => number = Date.now,
): void {
  if (!sink) return;
  try {
    const latencyMs = count(result.duration_api_ms);
    const ok = result.subtype === 'success' && result.is_error !== true;
    recordLlmCall({
      occurredAtEpoch: now() - (latencyMs ?? 0),
      provider: tag.provider,
      endpoint: tag.endpoint || 'primary',
      model: tag.model || null,
      purpose: tag.purpose || 'other',
      outcome: ok ? 'ok' : 'other',
      errorKind: ok ? null : shortText(String(result.subtype ?? 'error')),
      httpStatus: null,
      ...tokensFromUsage(result.usage),
      latencyMs,
    });
  } catch {
    // never into the call path
  }
}

/** The ledger purpose of an observer request label. */
export function purposeOfLabelKind(kind: string | undefined): LlmCallPurpose {
  switch (kind) {
    case 'init':
    case 'observation':
    case 'summary':
    case 'field_compression':
    case 'telegram_wrapup':
      return kind;
    default:
      return 'other';
  }
}

/** The ledger endpoint name of a key-pool id: `chain:<name>` is that fallback entry, anything else the primary. */
export function endpointOfPoolId(poolId: string | undefined | null): string {
  if (poolId && poolId.startsWith('chain:')) return poolId.slice('chain:'.length) || 'primary';
  return 'primary';
}
