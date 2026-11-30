import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  describeObserverFallbackEntry,
  hasNextChainHop,
  observerFallbackBreakerKey,
  observerFallbackBuiltins,
  parseObserverFallbacks,
  resolveObserverFallbackKey,
  runBreakerKey,
  type ObserverFallbackEndpoint,
} from '../../src/shared/observer-fallbacks.js';

const PROXY = { name: 'proxy', base_url: 'http://127.0.0.1:8317/v1', model: 'gpt-5', api_key_env: 'CHAIN_TEST_PROXY_KEY' };
const VLLM = { name: 'vllm', base_url: 'http://127.0.0.1:18000/v1', model: 'qwen3' };
const CLAUDE = { name: 'anthropic', provider: 'claude' };

function endpoint(key: ObserverFallbackEndpoint['key']): ObserverFallbackEndpoint {
  return { kind: 'endpoint', name: 'e', baseUrl: 'http://127.0.0.1:1/v1', model: 'm', key };
}

describe('parseObserverFallbacks', () => {
  it('reads empty, null and undefined as off', () => {
    for (const raw of [undefined, null, '', '   ', '[]', []]) {
      expect(parseObserverFallbacks(raw)).toEqual({ ok: true, entries: [] });
    }
  });

  it('reads endpoints and built-ins in order, from a plain array or a JSON string', () => {
    const chain = [PROXY, VLLM, CLAUDE];
    const expected = [
      { kind: 'endpoint', name: 'proxy', baseUrl: PROXY.base_url, model: 'gpt-5', key: { source: 'env', name: 'CHAIN_TEST_PROXY_KEY' } },
      { kind: 'endpoint', name: 'vllm', baseUrl: VLLM.base_url, model: 'qwen3', key: { source: 'none' } },
      { kind: 'builtin', name: 'anthropic', provider: 'claude' },
    ];
    expect(parseObserverFallbacks(chain)).toEqual({ ok: true, entries: expected });
    expect(parseObserverFallbacks(JSON.stringify(chain))).toEqual({ ok: true, entries: expected });
  });

  it('reads every key source', () => {
    const parsed = parseObserverFallbacks([
      { name: 'a', base_url: 'https://a.example/v1', model: 'm', api_key: 'sk-a' },
      { name: 'b', base_url: 'https://b.example/v1', model: 'm', api_key_file: '~/keys/b.txt' },
      { name: 'c', base_url: 'https://c.example/v1', model: 'm', api_key_file: '~/keys/c.json#token' },
    ]);
    expect(parsed.ok && parsed.entries.map(entry => entry.kind === 'endpoint' && entry.key)).toEqual([
      { source: 'inline', value: 'sk-a' },
      { source: 'file', path: '~/keys/b.txt' },
      { source: 'file', path: '~/keys/c.json', field: 'token' },
    ]);
  });

  it('accepts each built-in provider', () => {
    const parsed = parseObserverFallbacks(['claude', 'gemini', 'codex', 'openrouter'].map(provider => ({ name: provider, provider })));
    expect(parsed.ok).toBe(true);
  });

  const malformed: Array<[string, unknown, RegExp]> = [
    ['bad JSON', '[{"name":', /JSON array/],
    ['not an array', '{"name":"x"}', /JSON array/],
    ['a non-object entry', ['claude'], /entry 1 must be an object/],
    ['a missing name', [{ base_url: 'http://x/v1', model: 'm' }], /needs a "name"/],
    ['a name with invalid characters', [{ name: 'My Proxy', base_url: 'http://x/v1', model: 'm' }], /needs a "name"/],
    ['duplicate names', [PROXY, { ...VLLM, name: 'proxy' }], /names "proxy" more than once/],
    ['both provider and base_url', [{ name: 'x', provider: 'claude', base_url: 'http://x/v1' }], /both "provider" and "base_url"/],
    ['an unknown provider', [{ name: 'x', provider: 'mistral' }], /unknown provider/],
    ['openai-compatible as a built-in', [{ name: 'x', provider: 'openai-compatible' }], /unknown provider/],
    ['a built-in with endpoint fields', [{ name: 'x', provider: 'gemini', model: 'm' }], /cannot take "model"/],
    ['the same built-in twice', [{ name: 'a', provider: 'gemini' }, { name: 'b', provider: 'gemini' }], /built-in provider "gemini" more than once/],
    ['a missing base_url', [{ name: 'x', model: 'm' }], /needs a "base_url"/],
    ['a base_url that is not http(s)', [{ name: 'x', base_url: 'ftp://x/v1', model: 'm' }], /not an http\(s\) URL/],
    ['a missing model', [{ name: 'x', base_url: 'http://x/v1' }], /needs a "model"/],
    ['more than one key source', [{ ...VLLM, api_key: 'k', api_key_env: 'K' }], /more than one key source/],
    ['an empty key source', [{ ...VLLM, api_key_env: ' ' }], /empty "api_key_env"/],
    ['a key file with an empty field', [{ ...VLLM, api_key_file: '~/k.json#' }], /"path" or "path#field"/],
    ['an unknown field', [{ ...VLLM, apiKey: 'k' }], /unknown field "apiKey"/],
  ];
  for (const [label, raw, error] of malformed) {
    it(`refuses the whole chain for ${label}`, () => {
      const parsed = parseObserverFallbacks(raw);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        expect(parsed.error).toMatch(error);
        expect(parsed.error).toContain('CLAUDE_MEM_OBSERVER_FALLBACKS');
        expect(parsed.error).toContain('the whole chain is ignored');
      }
    });
  }

  it('never quotes a key value in its error', () => {
    const parsed = parseObserverFallbacks([{ ...VLLM, api_key: 'sk-secret-value', api_key_env: 'K' }]);
    expect(parsed.ok).toBe(false);
    expect(JSON.stringify(parsed)).not.toContain('sk-secret-value');
  });
});

describe('resolveObserverFallbackKey', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'chain-keys-'));
    mkdirSync(join(home, 'keys'));
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('sends no key for an entry without a key source', () => {
    expect(resolveObserverFallbackKey(endpoint({ source: 'none' }), {}, home)).toEqual({ ok: true, key: '' });
  });

  it('reads an inline key', () => {
    expect(resolveObserverFallbackKey(endpoint({ source: 'inline', value: 'sk-inline' }), {}, home)).toEqual({ ok: true, key: 'sk-inline' });
  });

  it('reads an environment variable, and reports one that is unset', () => {
    const entry = endpoint({ source: 'env', name: 'PROXY_KEY' });
    expect(resolveObserverFallbackKey(entry, { PROXY_KEY: ' sk-env \n' }, home)).toEqual({ ok: true, key: 'sk-env' });
    expect(resolveObserverFallbackKey(entry, {}, home)).toEqual({ ok: false, error: 'environment variable PROXY_KEY is not set' });
  });

  it('reads a key file as trimmed text, with ~ expanded to the home dir', () => {
    writeFileSync(join(home, 'keys', 'proxy.txt'), '  sk-file\n');
    expect(resolveObserverFallbackKey(endpoint({ source: 'file', path: '~/keys/proxy.txt' }), {}, home))
      .toEqual({ ok: true, key: 'sk-file' });
  });

  it('reads a top-level JSON field of a key file', () => {
    writeFileSync(join(home, 'keys', 'auth.json'), JSON.stringify({ access_token: 'sk-json', other: 1 }));
    expect(resolveObserverFallbackKey(endpoint({ source: 'file', path: '~/keys/auth.json', field: 'access_token' }), {}, home))
      .toEqual({ ok: true, key: 'sk-json' });
    const missing = resolveObserverFallbackKey(endpoint({ source: 'file', path: '~/keys/auth.json', field: 'other' }), {}, home);
    expect(missing).toEqual({ ok: false, error: 'key file ~/keys/auth.json has no string field "other"' });
  });

  it('reports a missing, empty, or non-JSON key file without the key', () => {
    expect(resolveObserverFallbackKey(endpoint({ source: 'file', path: '~/keys/none.txt' }), {}, home))
      .toEqual({ ok: false, error: 'key file ~/keys/none.txt cannot be read (ENOENT)' });
    writeFileSync(join(home, 'keys', 'empty.txt'), '\n');
    expect(resolveObserverFallbackKey(endpoint({ source: 'file', path: '~/keys/empty.txt' }), {}, home))
      .toEqual({ ok: false, error: 'key file ~/keys/empty.txt is empty' });
    writeFileSync(join(home, 'keys', 'text.txt'), 'sk-not-json');
    const notJson = resolveObserverFallbackKey(endpoint({ source: 'file', path: '~/keys/text.txt', field: 'token' }), {}, home);
    expect(notJson).toEqual({ ok: false, error: 'key file ~/keys/text.txt is not JSON' });
  });
});

describe('breaker keys', () => {
  it('gives each endpoint entry its own key and a built-in its provider', () => {
    const parsed = parseObserverFallbacks([PROXY, VLLM, CLAUDE]);
    expect(parsed.ok && parsed.entries.map(observerFallbackBreakerKey)).toEqual(['chain:proxy', 'chain:vllm', 'claude']);
  });

  it('keys a run on its chain endpoint when it has one', () => {
    expect(runBreakerKey('openai-compatible', 'proxy')).toBe('chain:proxy');
    expect(runBreakerKey('openai-compatible', null)).toBe('openai-compatible');
    expect(runBreakerKey('gemini', undefined)).toBe('gemini');
  });

  it('lists the built-ins of a valid chain only', () => {
    expect(observerFallbackBuiltins([PROXY, CLAUDE])).toEqual(['claude']);
    expect(observerFallbackBuiltins('[{')).toEqual([]);
  });

  it('describes an entry without its key or base URL', () => {
    const parsed = parseObserverFallbacks([{ ...VLLM, base_url: 'http://user:pw@127.0.0.1:18000/v1', api_key: 'sk-hidden' }]);
    const line = parsed.ok ? describeObserverFallbackEntry(parsed.entries[0], {}) : '';
    expect(line).toBe('vllm (endpoint, model qwen3, key from inline)');
    expect(line).not.toContain('sk-hidden');
    expect(line).not.toContain('pw@');
  });
});

describe('hasNextChainHop', () => {
  const chain = [
    { name: 'gmail2', base_url: 'http://127.0.0.1:8317/v1', model: 'a' },
    { name: 'sirius', base_url: 'http://127.0.0.1:8317/v1', model: 'b' },
  ];

  it('gives the primary the whole chain', () => {
    expect(hasNextChainHop(chain, undefined)).toBe(true);
    expect(hasNextChainHop(chain, 'openai-compatible')).toBe(true);
  });

  it('gives a chain entry only what follows it', () => {
    expect(hasNextChainHop(chain, 'chain:gmail2')).toBe(true);
    expect(hasNextChainHop(chain, 'chain:sirius')).toBe(false);
    expect(hasNextChainHop(chain, 'chain:removed')).toBe(false);
  });

  it('treats a missing or invalid chain as none', () => {
    expect(hasNextChainHop(undefined, undefined)).toBe(false);
    expect(hasNextChainHop('not json', undefined)).toBe(false);
  });
});
