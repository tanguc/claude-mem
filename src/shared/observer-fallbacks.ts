/**
 * CLAUDE_MEM_OBSERVER_FALLBACKS: an ordered chain of places observer work may
 * go while the selected provider (CLAUDE_MEM_PROVIDER, or the source's mapped
 * provider) cannot serve. One weekly allowance running dry used to stop memory
 * until it reset when the single CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER could not
 * take the work either; a chain keeps trying the next place, top to bottom.
 *
 * Two kinds of entry:
 *  - an endpoint: any OpenAI-compatible server, local or remote, with its own
 *    base URL, model and key (a gateway, a provider called directly, vLLM,
 *    Ollama, LM Studio). It runs on the openai-compatible provider with that
 *    tuple instead of the CLAUDE_MEM_OPENAI_COMPAT_* settings;
 *  - a built-in: one of claude-mem's own providers, with its own settings and
 *    credentials, exactly as it would run as the single fallback.
 *
 * Written in settings.json as a plain JSON array or as a JSON string, the same
 * tolerance as CLAUDE_MEM_PROVIDER_BY_SOURCE. Empty is off: dispatch is then
 * upstream's, single fallback included. A malformed value is ignored as a
 * whole (never half-applied): dispatch warns once and behaves as if it were
 * unset.
 *
 * One parse for dispatch, the doctor and the settings validation. Key values
 * never leave this module except as the resolved string handed to the request.
 */

import { readFileSync } from 'fs';
import { expandTilde } from './paths.js';
import type { QuotaProvider } from './quota-cooldown.js';

export const OBSERVER_FALLBACKS_SETTING = 'CLAUDE_MEM_OBSERVER_FALLBACKS';

/** The built-in providers an entry may name. openai-compatible is an endpoint entry instead. */
export const OBSERVER_FALLBACK_BUILTINS = ['claude', 'gemini', 'codex', 'openrouter'] as const;
export type ObserverFallbackBuiltin = typeof OBSERVER_FALLBACK_BUILTINS[number];

export const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

/** Where an endpoint entry's key comes from. Never the value itself except for 'inline'. */
export type ObserverFallbackKeySource =
  | { source: 'none' }
  | { source: 'inline'; value: string }
  | { source: 'env'; name: string }
  | { source: 'file'; path: string; field?: string };

export interface ObserverFallbackEndpoint {
  kind: 'endpoint';
  name: string;
  baseUrl: string;
  model: string;
  key: ObserverFallbackKeySource;
}

export interface ObserverFallbackBuiltinEntry {
  kind: 'builtin';
  name: string;
  provider: ObserverFallbackBuiltin;
}

export type ObserverFallbackEntry = ObserverFallbackEndpoint | ObserverFallbackBuiltinEntry;

export type ObserverFallbacksParse =
  | { ok: true; entries: ObserverFallbackEntry[] }
  | { ok: false; error: string };

const ENDPOINT_FIELDS = new Set(['name', 'base_url', 'model', 'api_key', 'api_key_env', 'api_key_file']);
const BUILTIN_FIELDS = new Set(['name', 'provider']);
const KEY_FIELDS = ['api_key', 'api_key_env', 'api_key_file'] as const;

const CHAIN_IGNORED = 'the whole chain is ignored';

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Parse the chain. Unknown fields are refused rather than ignored: a typo such
 * as `apiKey` would otherwise run the entry keyless and earn a 401 on every
 * request, which reads as a broken endpoint rather than a broken setting.
 */
export function parseObserverFallbacks(raw: unknown): ObserverFallbacksParse {
  return parseEntries(raw, OBSERVER_FALLBACKS_SETTING, CHAIN_IGNORED);
}

/** `subject` opens every error (what is malformed) and `consequence` closes it (what that means). */
function parseEntries(raw: unknown, subject: string, consequence: string): ObserverFallbacksParse {
  const invalid = (error: string): ObserverFallbacksParse => ({ ok: false, error: `${subject} ${error}; ${consequence}` });
  if (raw === undefined || raw === null) return { ok: true, entries: [] };
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (text === '') return { ok: true, entries: [] };
    try {
      parsed = JSON.parse(text);
    } catch {
      return invalid('must be empty or a JSON array of fallback entries');
    }
  }
  if (!Array.isArray(parsed)) return invalid('must be a JSON array of fallback entries');

  const entries: ObserverFallbackEntry[] = [];
  const names = new Set<string>();
  const builtins = new Set<string>();
  for (const [index, item] of parsed.entries()) {
    const at = `entry ${index + 1}`;
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return invalid(`${at} must be an object`);
    const record = item as Record<string, unknown>;
    const name = record.name;
    if (typeof name !== 'string' || !NAME_PATTERN.test(name)) {
      return invalid(`${at} needs a "name" made of a-z, 0-9, ".", "_" or "-", starting with a letter or digit`);
    }
    const label = `entry "${name}"`;
    if (names.has(name)) return invalid(`names "${name}" more than once`);
    names.add(name);

    const hasProvider = 'provider' in record;
    const hasBaseUrl = 'base_url' in record;
    if (hasProvider && hasBaseUrl) return invalid(`${label} has both "provider" and "base_url"; use one`);

    if (hasProvider) {
      const provider = record.provider;
      if (typeof provider !== 'string' || !(OBSERVER_FALLBACK_BUILTINS as readonly string[]).includes(provider)) {
        return invalid(`${label} names an unknown provider; use one of: ${OBSERVER_FALLBACK_BUILTINS.join(', ')}`);
      }
      const extra = Object.keys(record).find(field => !BUILTIN_FIELDS.has(field));
      if (extra) return invalid(`${label} is a built-in provider and cannot take "${extra}"`);
      // One breaker per built-in provider (its own quota-cooldown key), so a
      // second entry for it would share the first one's cooldown.
      if (builtins.has(provider)) return invalid(`names the built-in provider "${provider}" more than once`);
      builtins.add(provider);
      entries.push({ kind: 'builtin', name, provider: provider as ObserverFallbackBuiltin });
      continue;
    }

    const extra = Object.keys(record).find(field => !ENDPOINT_FIELDS.has(field));
    if (extra) return invalid(`${label} has an unknown field "${extra}"`);
    const baseUrl = typeof record.base_url === 'string' ? record.base_url.trim() : '';
    if (!baseUrl) return invalid(`${label} needs a "base_url" (or a "provider" for a built-in)`);
    if (!isHttpUrl(baseUrl)) return invalid(`${label} has a "base_url" that is not an http(s) URL`);
    const model = typeof record.model === 'string' ? record.model.trim() : '';
    if (!model) return invalid(`${label} needs a "model"`);

    const keyFields = KEY_FIELDS.filter(field => field in record);
    if (keyFields.length > 1) return invalid(`${label} has more than one key source (${keyFields.join(', ')}); use one`);
    let key: ObserverFallbackKeySource = { source: 'none' };
    if (keyFields.length === 1) {
      const field = keyFields[0];
      const value = typeof record[field] === 'string' ? (record[field] as string).trim() : '';
      if (!value) return invalid(`${label} has an empty "${field}"`);
      if (field === 'api_key') key = { source: 'inline', value };
      else if (field === 'api_key_env') key = { source: 'env', name: value };
      else {
        // `path#field` reads one top-level JSON field. The last '#' splits, so
        // a directory name containing '#' still works when a field is named.
        const hash = value.lastIndexOf('#');
        const path = hash >= 0 ? value.slice(0, hash) : value;
        const jsonField = hash >= 0 ? value.slice(hash + 1) : undefined;
        if (!path || jsonField === '') return invalid(`${label} has an "api_key_file" that is not "path" or "path#field"`);
        key = { source: 'file', path, ...(jsonField ? { field: jsonField } : {}) };
      }
    }
    entries.push({ kind: 'endpoint', name, baseUrl, model, key });
  }
  return { ok: true, entries };
}

/**
 * The key an endpoint entry sends, read now (a rotated key file or a changed
 * environment is picked up without a restart). An entry without a key source
 * resolves to '' and sends no Authorization header (local servers). A key
 * source that yields nothing is an error: the entry cannot serve, and dispatch
 * moves on. The error never contains the key.
 */
export function resolveObserverFallbackKey(
  entry: ObserverFallbackEndpoint,
  env: NodeJS.ProcessEnv = process.env,
  home?: string,
): { ok: true; key: string } | { ok: false; error: string } {
  const key = entry.key;
  switch (key.source) {
    case 'none': return { ok: true, key: '' };
    case 'inline': return { ok: true, key: key.value };
    case 'env': {
      const value = (env[key.name] ?? '').trim();
      return value ? { ok: true, key: value } : { ok: false, error: `environment variable ${key.name} is not set` };
    }
    case 'file': {
      const path = home === undefined ? expandTilde(key.path) : expandTilde(key.path, home);
      let text: string;
      try {
        text = readFileSync(path, 'utf8');
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return { ok: false, error: `key file ${key.path} cannot be read${code ? ` (${code})` : ''}` };
      }
      if (!key.field) {
        const value = text.trim();
        return value ? { ok: true, key: value } : { ok: false, error: `key file ${key.path} is empty` };
      }
      let document: unknown;
      try {
        document = JSON.parse(text.replace(/^﻿/, ''));
      } catch {
        return { ok: false, error: `key file ${key.path} is not JSON` };
      }
      const value = typeof document === 'object' && document !== null && !Array.isArray(document)
        ? (document as Record<string, unknown>)[key.field]
        : undefined;
      return typeof value === 'string' && value.trim()
        ? { ok: true, key: value.trim() }
        : { ok: false, error: `key file ${key.path} has no string field "${key.field}"` };
    }
  }
}

/** Prefix of an endpoint entry's quota-cooldown key. */
export const CHAIN_BREAKER_PREFIX = 'chain:';

/**
 * CLAUDE_MEM_OBSERVER_REFUSAL_FALLBACKS: endpoints a batch goes to, top to
 * bottom, when the observer model refuses it on its safeguards (a Claude
 * "claude refusal (cyber)" relayed by a gateway). The same input gets the same
 * verdict from the same model, so the batch is sent to a different model
 * instead of being dropped. Endpoint entries only, in the
 * CLAUDE_MEM_OBSERVER_FALLBACKS format; each is tried once per refusal.
 */
export const OBSERVER_REFUSAL_FALLBACKS_SETTING = 'CLAUDE_MEM_OBSERVER_REFUSAL_FALLBACKS';

/** Key-pool id prefix of a refusal hop, so the call ledger names it `refusal-<name>`. */
export const REFUSAL_POOL_PREFIX = `${CHAIN_BREAKER_PREFIX}refusal-`;

export function parseObserverRefusalFallbacks(raw: unknown): ObserverEndpointsParse {
  return parseEndpointEntries(raw, OBSERVER_REFUSAL_FALLBACKS_SETTING, CHAIN_IGNORED);
}

export type ObserverEndpointsParse =
  | { ok: true; entries: ObserverFallbackEndpoint[] }
  | { ok: false; error: string };

/** The same entries, for a list that only takes endpoints (refusal fallbacks, observer-routes.ts). */
export function parseEndpointEntries(raw: unknown, subject: string, consequence: string): ObserverEndpointsParse {
  const parsed = parseEntries(raw, subject, consequence);
  if (!parsed.ok) return parsed;
  const builtin = parsed.entries.find(entry => entry.kind === 'builtin');
  if (builtin) {
    return { ok: false, error: `${subject} entry "${builtin.name}" names a built-in provider; only endpoint entries are allowed; ${consequence}` };
  }
  return { ok: true, entries: parsed.entries as ObserverFallbackEndpoint[] };
}

/** The built-in providers the chain names. A malformed chain names none, because dispatch ignores it. */
export function observerFallbackBuiltins(raw: unknown): ObserverFallbackBuiltin[] {
  const parsed = parseObserverFallbacks(raw);
  return parsed.ok ? parsed.entries.flatMap(entry => (entry.kind === 'builtin' ? [entry.provider] : [])) : [];
}

/**
 * The quota-cooldown key an entry's breaker lives under. An endpoint entry has
 * its own (`chain:<name>`), so two endpoints never share a cooldown, and
 * neither shares the primary openai-compatible provider's. A built-in entry is
 * its provider: it runs on that provider's credentials and account, and the
 * provider arms and clears that key itself (Codex does so inside its query).
 */
/**
 * Whether the observer chain still has a hop after the request that uses this
 * key pool: the primary (no pool id, or a non-chain one) has the whole chain
 * after it, a chain entry has whatever follows it. An invalid chain counts as
 * none, the same as the dispatcher treats it.
 */
export function hasNextChainHop(raw: unknown, poolId: string | undefined): boolean {
  const parsed = parseObserverFallbacks(raw);
  if (!parsed.ok || parsed.entries.length === 0) return false;
  if (!poolId?.startsWith(CHAIN_BREAKER_PREFIX)) return true;
  const index = parsed.entries.findIndex(entry => entry.name === poolId.slice(CHAIN_BREAKER_PREFIX.length));
  return index >= 0 && index < parsed.entries.length - 1;
}

export function observerFallbackBreakerKey(entry: ObserverFallbackEntry): QuotaProvider {
  return entry.kind === 'endpoint' ? `${CHAIN_BREAKER_PREFIX}${entry.name}` : entry.provider;
}

/**
 * The breaker key of a run: its chain endpoint's when it runs on one
 * (session.observerChainEntry), else its provider's.
 */
export function runBreakerKey(provider: QuotaProvider, chainEntry: string | null | undefined): QuotaProvider {
  return chainEntry ? `${CHAIN_BREAKER_PREFIX}${chainEntry}` : provider;
}

/**
 * Chain-entry name of a run on an observer route (observer-routes.ts), so its
 * breaker key is `chain:route/<route>`. A chain entry's own name has no "/".
 */
export const ROUTE_ENTRY_PREFIX = 'route/';

export function routeChainEntry(route: string): string {
  return `${ROUTE_ENTRY_PREFIX}${route}`;
}

/** The route a run's chain entry names, or null for a run on no route. */
export function routeOfChainEntry(chainEntry: string | null | undefined): string | null {
  return chainEntry?.startsWith(ROUTE_ENTRY_PREFIX) ? chainEntry.slice(ROUTE_ENTRY_PREFIX.length) : null;
}

/** Whether a breaker key belongs to a route: its work goes nowhere else, and it holds back no other session. */
export function isRouteBreakerKey(key: string): boolean {
  return key.startsWith(`${CHAIN_BREAKER_PREFIX}${ROUTE_ENTRY_PREFIX}`);
}

/** The entry name of a chain endpoint's breaker key, else null. */
export function chainEntryOfBreakerKey(key: string): string | null {
  return key.startsWith(CHAIN_BREAKER_PREFIX) ? key.slice(CHAIN_BREAKER_PREFIX.length) : null;
}

/** One line per entry for the doctor: never a key value, and no base URL (it can carry userinfo). */
export function describeObserverFallbackEntry(entry: ObserverFallbackEntry, env: NodeJS.ProcessEnv = process.env): string {
  if (entry.kind === 'builtin') return `${entry.name} (built-in ${entry.provider})`;
  const resolved = resolveObserverFallbackKey(entry, env);
  const key = entry.key.source === 'none'
    ? 'no key'
    : resolved.ok ? `key from ${entry.key.source}` : `key unavailable: ${resolved.error}`;
  return `${entry.name} (endpoint, model ${entry.model}, ${key})`;
}
