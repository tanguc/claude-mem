import { describe, it, expect, beforeEach, afterEach, afterAll, setSystemTime, spyOn } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import type { ActiveSession } from '../../src/services/worker-types.js';
import {
  describeObserverChain,
  getSelectedBreakerKey,
  getSelectedProvider,
  quotaServingProvider,
  resetQuotaFallbackStateForTesting,
  routeAroundUnservableProvider,
  selectProviderForGenerator,
} from '../../src/services/worker/provider-dispatch.js';
import {
  QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS,
  RATE_LIMIT_RECHECK_COOLDOWN_MS,
  getQuotaCooldown,
  isQuotaCooldownHolding,
  recordAuthCooldown,
  recordQuotaExhausted,
  resetQuotaCooldownsForTesting,
  tryAdmitQuotaProbe,
} from '../../src/shared/quota-cooldown.js';
import { setClaudeFallbackReadinessForTesting } from '../../src/shared/claude-fallback-readiness.js';
import { resetDependencyStatusesForTesting } from '../../src/shared/dependency-health.js';
import { OBSERVER_HEALTH_FILENAME, readObserverHealth } from '../../src/shared/observer-health.js';
import { paths } from '../../src/shared/paths.js';
import { logger } from '../../src/utils/logger.js';
import { ClassifiedProviderError } from '../../src/services/worker/provider-errors.js';
import { resolveObserverChainEndpointConfig } from '../../src/services/worker/OpenAICompatProvider.js';
import { observerFallbackChainCheck } from '../../src/npx-cli/commands/doctor.js';

const { SessionRoutes } = await import('../../src/services/worker/http/routes/SessionRoutes.js');

/**
 * CLAUDE_MEM_OBSERVER_FALLBACKS through the real dispatch, breaker and
 * SessionRoutes lifecycle. Settings are pinned with env vars, which
 * SettingsDefaultsManager applies last; the data dir is the per-run temp dir
 * tests/preload.ts pins, so the breaker ledger and observer-health are too.
 */
const ENV_KEYS = [
  'CLAUDE_MEM_PROVIDER',
  'CLAUDE_MEM_PROVIDER_BY_SOURCE',
  'CLAUDE_MEM_GEMINI_API_KEY',
  'CLAUDE_MEM_OPENROUTER_API_KEY',
  'CLAUDE_MEM_OPENROUTER_BASE_URL',
  'CLAUDE_MEM_PRO_FALLBACK_AT',
  'CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER',
  'CLAUDE_MEM_QUOTA_FALLBACK_AUTH_METHOD',
  'CLAUDE_MEM_OBSERVER_FALLBACKS',
  'CLAUDE_MEM_OPENAI_COMPAT_BASE_URL',
  'CLAUDE_MEM_OPENAI_COMPAT_MODEL',
  'CLAUDE_MEM_OPENAI_COMPAT_API_KEY',
  'CLAUDE_MEM_TIER_ROUTING_ENABLED',
  'CODEX_HOME',
  'CHAIN_TEST_PROXY_KEY',
] as const;

const INLINE_KEY = 'sk-chain-inline-0123456789';
const PROXY = { name: 'proxy', base_url: 'http://127.0.0.1:8317/v1', model: 'gpt-5.1', api_key: INLINE_KEY };
const VLLM = { name: 'vllm', base_url: 'http://127.0.0.1:18000/v1', model: 'qwen3-30b' };
const ANTHROPIC = { name: 'anthropic', provider: 'claude' };
const CHAIN = [PROXY, VLLM, ANTHROPIC];

/** The selection dispatch makes for a route that runs on chain endpoint `name`. */
const onEndpoint = (name: string, fallbackFrom = 'gemini') => ({
  provider: 'openai-compatible', gatewayProbeClaimId: null, fallbackFrom, chainEntry: name,
});

let warnLines: string[];
let infoLines: string[];
let spies: Array<ReturnType<typeof spyOn>>;
let savedEnv: Record<string, string | undefined>;
let previousClaudeReadiness: (() => boolean) | null;

function pin(env: Record<string, string>): void {
  Object.assign(process.env, {
    CLAUDE_MEM_PROVIDER: 'gemini',
    CLAUDE_MEM_GEMINI_API_KEY: 'gemini-test-key',
    CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER: 'claude',
    CLAUDE_MEM_OPENROUTER_API_KEY: '',
    CLAUDE_MEM_TIER_ROUTING_ENABLED: 'false',
  }, env);
}

function pinChain(chain: unknown = CHAIN, env: Record<string, string> = {}): void {
  pin({ CLAUDE_MEM_OBSERVER_FALLBACKS: typeof chain === 'string' ? chain : JSON.stringify(chain), ...env });
}

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  resetQuotaCooldownsForTesting();
  resetDependencyStatusesForTesting();
  resetQuotaFallbackStateForTesting();
  rmSync(join(paths.dataDir(), OBSERVER_HEALTH_FILENAME), { force: true });
  previousClaudeReadiness = setClaudeFallbackReadinessForTesting(() => true);
  warnLines = [];
  infoLines = [];
  spies = [
    spyOn(logger, 'warn').mockImplementation((_component: string, message: string) => { warnLines.push(message); }),
    spyOn(logger, 'info').mockImplementation((_component: string, message: string) => { infoLines.push(message); }),
    spyOn(logger, 'debug').mockImplementation(() => {}),
    spyOn(logger, 'error').mockImplementation(() => {}),
  ];
});

afterEach(() => {
  setSystemTime();
  setClaudeFallbackReadinessForTesting(previousClaudeReadiness);
  spies.forEach(spy => spy.mockRestore());
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  resetQuotaCooldownsForTesting();
  resetQuotaFallbackStateForTesting();
});

afterAll(() => {
  resetQuotaCooldownsForTesting();
});

describe('observer fallback chain: dispatch', () => {
  it('with the setting empty, dispatch is upstream: the single fallback, no chain fields', () => {
    pin({ CLAUDE_MEM_OBSERVER_FALLBACKS: '' });
    expect(selectProviderForGenerator()).toEqual({ provider: 'gemini', gatewayProbeClaimId: null });
    recordQuotaExhausted('gemini', 'Daily limit reached');
    expect(selectProviderForGenerator()).toEqual({ provider: 'claude', gatewayProbeClaimId: null, fallbackFrom: 'gemini' });
    expect(describeObserverChain()).toBeNull();
    expect(getSelectedBreakerKey()).toBe('claude');
    // Upstream does not route around a refused credential.
    resetQuotaCooldownsForTesting();
    recordAuthCooldown('gemini', 'API key not valid');
    expect(selectProviderForGenerator()).toEqual({ provider: 'gemini', gatewayProbeClaimId: null });
  });

  it('keeps the primary while it serves', () => {
    pinChain();
    expect(selectProviderForGenerator()).toEqual({ provider: 'gemini', gatewayProbeClaimId: null });
    expect(warnLines.filter(line => line.startsWith('Observer fallback chain'))).toEqual([]);
  });

  it('replaces CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER: a held primary goes to the first entry, not Claude', () => {
    pinChain();
    recordQuotaExhausted('gemini', 'Weekly allowance exhausted', 'seven_day');
    expect(selectProviderForGenerator()).toEqual(onEndpoint('proxy'));
    expect(getSelectedProvider()).toBe('openai-compatible');
    expect(getSelectedBreakerKey()).toBe('chain:proxy');
  });

  it('walks top to bottom, each entry on its own breaker', () => {
    pinChain();
    recordQuotaExhausted('gemini', 'Daily limit reached');
    recordQuotaExhausted('chain:proxy', 'Too many requests', 'rate_limit');
    // vllm is an endpoint of the same provider, but its breaker is its own.
    expect(isQuotaCooldownHolding('chain:vllm')).toBe(false);
    expect(isQuotaCooldownHolding('openai-compatible')).toBe(false);
    expect(selectProviderForGenerator()).toEqual(onEndpoint('vllm'));

    recordQuotaExhausted('chain:vllm', 'connection refused', 'unavailable');
    expect(selectProviderForGenerator()).toEqual({ provider: 'claude', gatewayProbeClaimId: null, fallbackFrom: 'gemini' });

    // Clearing one endpoint's breaker leaves the other's armed.
    resetQuotaFallbackStateForTesting();
    recordQuotaExhausted('chain:vllm', 'connection refused', 'unavailable');
    expect(getQuotaCooldown('chain:proxy')?.window).toBe('rate_limit');
    expect(getQuotaCooldown('chain:vllm')?.window).toBe('unavailable');
  });

  it('waits on the primary when no hop can serve', () => {
    pinChain();
    setClaudeFallbackReadinessForTesting(() => false);
    recordQuotaExhausted('gemini', 'Daily limit reached');
    recordQuotaExhausted('chain:proxy', 'Too many requests', 'rate_limit');
    recordQuotaExhausted('chain:vllm', 'Too many requests', 'rate_limit');
    expect(selectProviderForGenerator()).toEqual({ provider: 'gemini', gatewayProbeClaimId: null });
    expect(warnLines.some(line => line.startsWith("Observer fallback chain: no hop can serve gemini's work"))).toBe(true);
  });

  it('routes around a refused credential (auth), on the primary and on an entry', () => {
    pinChain();
    recordAuthCooldown('gemini', 'API key not valid');
    expect(selectProviderForGenerator()).toEqual(onEndpoint('proxy'));
    recordAuthCooldown('chain:proxy', 'Fallback endpoint "proxy" 401');
    expect(selectProviderForGenerator()).toEqual(onEndpoint('vllm'));
    expect(describeObserverChain()?.skipped).toEqual([
      { name: 'gemini', reason: 'held: auth' },
      { name: 'proxy', reason: 'held: auth' },
    ]);
  });

  it('passes over an endpoint whose key cannot be read, without arming its breaker', () => {
    pinChain([{ ...PROXY, api_key: undefined, api_key_env: 'CHAIN_TEST_PROXY_KEY' }, VLLM]);
    recordQuotaExhausted('gemini', 'Daily limit reached');
    expect(selectProviderForGenerator()).toEqual(onEndpoint('vllm'));
    expect(getQuotaCooldown('chain:proxy')).toBeNull();
    expect(describeObserverChain()?.skipped[1]).toEqual({ name: 'proxy', reason: 'unavailable: environment variable CHAIN_TEST_PROXY_KEY is not set' });
    process.env.CHAIN_TEST_PROXY_KEY = 'sk-from-env';
    expect(selectProviderForGenerator()).toEqual(onEndpoint('proxy'));
  });

  it('re-probes the primary once its window elapses, and it takes the work back', () => {
    pinChain();
    const t0 = Date.parse('2026-11-29T10:00:00Z');
    setSystemTime(new Date(t0));
    recordQuotaExhausted('gemini', 'Too many requests', 'rate_limit');
    expect(selectProviderForGenerator().provider).toBe('openai-compatible');

    setSystemTime(new Date(t0 + RATE_LIMIT_RECHECK_COOLDOWN_MS + 1));
    expect(selectProviderForGenerator()).toEqual({ provider: 'gemini', gatewayProbeClaimId: null });
    // One caller claims the single probe; the rest stay down the chain until it resolves.
    expect(tryAdmitQuotaProbe('gemini').admitted).toBe(true);
    expect(selectProviderForGenerator()).toEqual(onEndpoint('proxy'));
    expect(tryAdmitQuotaProbe('gemini').admitted).toBe(false);
  });

  it('re-probes a higher entry once its window elapses, below a still-held primary', () => {
    pinChain();
    const t0 = Date.parse('2026-11-29T10:00:00Z');
    setSystemTime(new Date(t0));
    recordQuotaExhausted('gemini', 'Weekly allowance exhausted', 'seven_day');
    recordQuotaExhausted('chain:proxy', 'Too many requests', 'rate_limit');
    expect(selectProviderForGenerator()).toEqual(onEndpoint('vllm'));

    setSystemTime(new Date(t0 + RATE_LIMIT_RECHECK_COOLDOWN_MS + 1));
    expect(selectProviderForGenerator()).toEqual(onEndpoint('proxy'));
    // The primary's quota window is longer: still held.
    expect(isQuotaCooldownHolding('gemini')).toBe(true);
    setSystemTime(new Date(t0 + QUOTA_EXHAUSTED_RECHECK_COOLDOWN_MS + 1));
    expect(selectProviderForGenerator()).toEqual({ provider: 'gemini', gatewayProbeClaimId: null });
  });

  it('skips a built-in entry that cannot serve, and one naming the primary', () => {
    pinChain([{ name: 'gem', provider: 'gemini' }, ANTHROPIC]);
    recordQuotaExhausted('gemini', 'Daily limit reached');
    // 'gem' is the primary itself (one provider, one breaker): Claude is next.
    expect(selectProviderForGenerator()).toEqual({ provider: 'claude', gatewayProbeClaimId: null, fallbackFrom: 'gemini' });
    setClaudeFallbackReadinessForTesting(() => false);
    expect(selectProviderForGenerator()).toEqual({ provider: 'gemini', gatewayProbeClaimId: null });
  });

  it('runs built-in entries on their own settings: codex with a ChatGPT login, openrouter with a key', () => {
    const codexHome = mkdtempSync(join(tmpdir(), 'chain-codex-'));
    try {
      pinChain([{ name: 'chatgpt', provider: 'codex' }, { name: 'or', provider: 'openrouter' }], {
        CODEX_HOME: codexHome,
        CLAUDE_MEM_OPENROUTER_BASE_URL: 'https://openrouter.ai/api/v1',
      });
      recordQuotaExhausted('gemini', 'Daily limit reached');
      // Neither is signed in / keyed yet.
      expect(selectProviderForGenerator()).toEqual({ provider: 'gemini', gatewayProbeClaimId: null });
      process.env.CLAUDE_MEM_OPENROUTER_API_KEY = 'sk-or-test';
      expect(selectProviderForGenerator()).toEqual({ provider: 'openrouter', gatewayProbeClaimId: null, fallbackFrom: 'gemini' });
      writeFileSync(join(codexHome, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'fixture' } }), { mode: 0o600 });
      expect(selectProviderForGenerator()).toEqual({ provider: 'codex', gatewayProbeClaimId: null, fallbackFrom: 'gemini' });
    } finally {
      rmSync(codexHome, { recursive: true, force: true });
    }
  });

  it('ignores a malformed chain as a whole, warns once, and runs the single fallback', () => {
    pinChain([PROXY, { ...VLLM, name: 'proxy' }]);
    recordQuotaExhausted('gemini', 'Daily limit reached');
    expect(selectProviderForGenerator()).toEqual({ provider: 'claude', gatewayProbeClaimId: null, fallbackFrom: 'gemini' });
    selectProviderForGenerator();
    const warnings = warnLines.filter(line => line.includes('CLAUDE_MEM_OBSERVER_FALLBACKS'));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('names "proxy" more than once');
    expect(warnings[0]).toContain('CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER applies');
    expect(warnings[0]).not.toContain(INLINE_KEY);
    expect(describeObserverChain()).toBeNull();
  });

  it('a malformed chain with the single fallback off waits on the primary, as upstream', () => {
    pinChain('[{"name":', { CLAUDE_MEM_QUOTA_FALLBACK_PROVIDER: 'off' });
    recordQuotaExhausted('gemini', 'Daily limit reached');
    expect(selectProviderForGenerator()).toEqual({ provider: 'gemini', gatewayProbeClaimId: null });
  });

  it('walks each source from its own primary', () => {
    pinChain(CHAIN, { CLAUDE_MEM_PROVIDER_BY_SOURCE: '{"codex":"claude"}' });
    recordQuotaExhausted('claude', 'Weekly limit reached', 'seven_day');
    // The codex source's primary is Claude: its built-in duplicate is skipped.
    expect(selectProviderForGenerator('codex')).toEqual(onEndpoint('proxy', 'claude'));
    expect(selectProviderForGenerator('claude-code')).toEqual({ provider: 'gemini', gatewayProbeClaimId: null });
  });

  it('keeps the Claude credential stand-in ahead of the chain', () => {
    pinChain(CHAIN, {
      CLAUDE_MEM_PROVIDER: 'claude',
      CLAUDE_MEM_QUOTA_FALLBACK_AUTH_METHOD: 'subscription',
    });
    const savedToken = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'oauth-fixture';
    try {
      recordQuotaExhausted('claude', 'Credit balance too low', undefined, undefined, undefined, 'api-key');
      expect(selectProviderForGenerator()).toEqual({ provider: 'claude', gatewayProbeClaimId: null });
      // Once the stand-in is spent too (an untagged re-arm), the chain takes over.
      recordQuotaExhausted('claude', 'Weekly limit reached', 'seven_day');
      expect(selectProviderForGenerator()).toEqual(onEndpoint('proxy', 'claude'));
    } finally {
      if (savedToken === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = savedToken;
    }
  });
});

describe('observer fallback chain: routing around a hop that cannot serve', () => {
  it('arms the failing hop only when another hop can take the work', () => {
    pinChain();
    recordQuotaExhausted('gemini', 'Daily limit reached');
    // proxy keeps answering without usable output, or its outage outlived the retries.
    expect(routeAroundUnservableProvider('chain:proxy', 'upstream 503', 'unavailable', undefined, { platformSource: 'claude-code' }))
      .toBe('chain:vllm');
    expect(getQuotaCooldown('chain:proxy')?.window).toBe('unavailable');
    expect(selectProviderForGenerator()).toEqual(onEndpoint('vllm'));

    expect(routeAroundUnservableProvider('chain:vllm', 'Too many requests', 'rate_limit')).toBe('claude');
    setClaudeFallbackReadinessForTesting(() => false);
    // Nothing else can serve: nothing is armed and the caller keeps its own handling.
    resetQuotaCooldownsForTesting();
    recordQuotaExhausted('gemini', 'Daily limit reached');
    recordQuotaExhausted('chain:proxy', 'x', 'rate_limit');
    recordQuotaExhausted('chain:vllm', 'x', 'rate_limit');
    expect(routeAroundUnservableProvider('chain:vllm', 'again', 'rate_limit')).toBeNull();
  });

  it('routes the primary around to the first entry, and a failing entry back to a recovered primary', () => {
    pinChain();
    expect(routeAroundUnservableProvider('gemini', 'upstream 503', 'unavailable')).toBe('chain:proxy');
    expect(isQuotaCooldownHolding('gemini')).toBe(true);
    resetQuotaCooldownsForTesting();
    expect(routeAroundUnservableProvider('chain:vllm', 'upstream 503', 'unavailable')).toBe('gemini');
  });

  it('names the serving hop for the quota notice by its breaker key', () => {
    pinChain();
    recordQuotaExhausted('gemini', 'Daily limit reached');
    expect(quotaServingProvider('gemini')).toBe('chain:proxy');
    recordQuotaExhausted('chain:proxy', 'x', 'rate_limit');
    expect(quotaServingProvider('chain:proxy')).toBe('chain:vllm');
  });
});

describe('observer fallback chain: visibility', () => {
  it('logs and records in observer-health which hop serves and why the others were skipped, never the key', () => {
    pinChain();
    recordQuotaExhausted('gemini', 'Weekly allowance exhausted', 'seven_day');
    recordAuthCooldown('chain:proxy', 'Fallback endpoint "proxy" 401');
    selectProviderForGenerator();
    selectProviderForGenerator();

    const lines = warnLines.filter(line => line.startsWith('Observer fallback chain'));
    expect(lines).toEqual([
      'Observer fallback chain: "vllm" is serving gemini\'s work. Skipped: gemini (held: seven_day), proxy (held: auth)',
    ]);
    expect(readObserverHealth()?.observerChain).toMatchObject({
      primary: 'gemini',
      serving: 'vllm',
      skipped: [{ name: 'gemini', reason: 'held: seven_day' }, { name: 'proxy', reason: 'held: auth' }],
    });
    expect(readFileSync(join(paths.dataDir(), OBSERVER_HEALTH_FILENAME), 'utf8')).not.toContain(INLINE_KEY);

    // Recovery is logged once too.
    resetQuotaCooldownsForTesting();
    selectProviderForGenerator();
    expect(infoLines).toContain('Observer fallback chain: primary gemini is serving again');
    expect(readObserverHealth()?.observerChain).toMatchObject({ serving: 'gemini', skipped: [] });
  });

  it('the doctor lists the chain without keys, warns on a key it cannot read, and shows what the worker serves', () => {
    const check = observerFallbackChainCheck(JSON.stringify([...CHAIN, { name: 'nano', base_url: 'https://nano-gpt.com/api/v1', model: 'm', api_key_env: 'CHAIN_TEST_PROXY_KEY' }]), {
      primary: 'gemini', serving: 'vllm', skipped: [{ name: 'gemini', reason: 'held: seven_day' }],
    }, {});
    expect(check?.status).toBe('warn');
    expect(check?.detail).toContain('1. proxy (endpoint, model gpt-5.1, key from inline)');
    expect(check?.detail).toContain('2. vllm (endpoint, model qwen3-30b, no key)');
    expect(check?.detail).toContain('3. anthropic (built-in claude)');
    expect(check?.detail).toContain('key unavailable: environment variable CHAIN_TEST_PROXY_KEY is not set');
    expect(check?.detail).toContain('now: "vllm" is serving (primary gemini); skipped gemini (held: seven_day)');
    expect(check?.detail).not.toContain(INLINE_KEY);
    expect(check?.detail).not.toContain('127.0.0.1');

    expect(observerFallbackChainCheck('')).toBeNull();
    const malformed = observerFallbackChainCheck('[{"name":"x","provider":"claude","base_url":"http://x/v1"}]');
    expect(malformed?.status).toBe('warn');
    expect(malformed?.detail).toContain('both "provider" and "base_url"');
  });
});

describe('observer fallback chain: the endpoint config', () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'chain-config-')); });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  function settingsWith(chain: unknown): string {
    const path = join(dir, 'settings.json');
    // A plain JSON array in settings.json, as the owner writes it by hand.
    writeFileSync(path, JSON.stringify({ CLAUDE_MEM_OBSERVER_FALLBACKS: chain }));
    return path;
  }

  it('runs the entry with its own base URL, model, key, key pool and a pinned model', () => {
    const config = resolveObserverChainEndpointConfig('proxy', settingsWith(CHAIN));
    expect(config).toMatchObject({
      apiKey: INLINE_KEY,
      apiKeys: [INLINE_KEY],
      requiresApiKey: true,
      model: 'gpt-5.1',
      apiUrl: 'http://127.0.0.1:8317/v1/chat/completions',
      poolId: 'chain:proxy',
      pinModel: true,
    });
    expect(config.preset.label).toBe('Fallback endpoint "proxy"');
  });

  it('a local server without a key source sends no key', () => {
    expect(resolveObserverChainEndpointConfig('vllm', settingsWith(CHAIN))).toMatchObject({
      apiKey: '', apiKeys: [], requiresApiKey: false, model: 'qwen3-30b',
    });
  });

  it('a key that cannot be read now is a refused credential for this entry', () => {
    const path = settingsWith([{ ...VLLM, api_key_file: join(dir, 'missing.txt') }]);
    let thrown: unknown;
    try { resolveObserverChainEndpointConfig('vllm', path); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(ClassifiedProviderError);
    expect((thrown as ClassifiedProviderError).kind).toBe('auth_invalid');
  });

  it('an entry gone from the chain is a setup error', () => {
    let thrown: unknown;
    try { resolveObserverChainEndpointConfig('gone', settingsWith(CHAIN)); } catch (error) { thrown = error; }
    expect((thrown as ClassifiedProviderError).kind).toBe('setup_required');
  });
});

describe('observer fallback chain: SessionRoutes lifecycle', () => {
  function makeSession(): ActiveSession {
    return {
      sessionDbId: 91,
      contentSessionId: 'content-91',
      memorySessionId: 'memory-91',
      project: 'project',
      platformSource: 'claude',
      userPrompt: 'prompt',
      abortController: new AbortController(),
      generatorPromise: null,
      lastPromptNumber: 3,
      startTime: Date.now(),
      cumulativeInputTokens: 0,
      cumulativeOutputTokens: 0,
      earliestPendingTimestamp: null,
      claimedMessageIds: [],
      conversationHistory: [],
      currentProvider: null,
      consecutiveRestarts: 0,
      consecutiveInvalidOutputs: 0,
      consecutiveContextOverflows: 0,
      lastGeneratorActivity: Date.now(),
    };
  }

  const nextTick = () => new Promise<void>(resolve => setTimeout(resolve, 5));
  const hang = () => new Promise<void>(() => {});

  function buildRoutes(
    session: ActiveSession,
    agents: { gemini: (s: ActiveSession) => Promise<void>; compat: (s: ActiveSession) => Promise<void>; claude?: (s: ActiveSession) => Promise<void> },
  ) {
    let pending = 1;
    const sessionManager = {
      getSession: () => session,
      getMessageBuffer: () => ({ getPendingCount: () => pending, peekTypes: () => [] }),
      discardBufferedWork: () => { const dropped = pending; pending = 0; return dropped; },
      removeSessionImmediate: () => {},
      getResumableSessionIds: () => [],
    };
    const routes = new SessionRoutes(
      sessionManager as any,
      {} as any,
      { startSession: agents.claude ?? (async () => { await hang(); }) } as any,
      { startSession: agents.gemini } as any,
      { startSession: async () => {} } as any,
      {} as any,
      {} as any,
      { finalizeSession: async () => {} } as any,
      undefined,
      { startSession: agents.compat } as any,
    );
    return Object.assign(routes, { capture: () => { pending = 1; } });
  }

  it('runs a held primary\'s work on the chain endpoint, admitted through that endpoint\'s own breaker', async () => {
    pinChain();
    recordQuotaExhausted('gemini', 'Daily limit reached');
    const session = makeSession();
    const seen: Array<string | null | undefined> = [];
    const routes = buildRoutes(session, {
      gemini: async () => { throw new Error('gemini is held and must not start'); },
      compat: async (s) => { seen.push(s.observerChainEntry); await hang(); },
    });

    await routes.ensureGeneratorRunning(session.sessionDbId, 'observation');
    await nextTick();
    expect(seen).toEqual(['proxy']);
    expect(session.currentProvider).toBe('openai-compatible');
    expect(session.fallbackFrom).toBe('gemini');
  });

  it('an auth refusal on the endpoint arms only its breaker, and the next event goes to the next hop', async () => {
    pinChain();
    recordQuotaExhausted('gemini', 'Daily limit reached');
    const session = makeSession();
    const seen: Array<string | null | undefined> = [];
    const routes = buildRoutes(session, {
      gemini: async () => {},
      compat: async (s) => {
        seen.push(s.observerChainEntry);
        if (s.observerChainEntry === 'proxy') {
          s.abortReason = 'auth:auth_invalid';
          s.abortController.abort();
          throw new ClassifiedProviderError('Fallback endpoint "proxy" unauthorized (status 401)', { kind: 'auth_invalid', cause: null });
        }
        await hang();
      },
    });

    await routes.ensureGeneratorRunning(session.sessionDbId, 'observation');
    await session.generatorPromise;
    await nextTick();
    expect(getQuotaCooldown('chain:proxy')?.cause).toBe('auth');
    expect(getQuotaCooldown('openai-compatible')).toBeNull();
    expect(getQuotaCooldown('chain:vllm')).toBeNull();

    routes.capture();
    await routes.ensureGeneratorRunning(session.sessionDbId, 'observation');
    await nextTick();
    expect(seen).toEqual(['proxy', 'vllm']);
  });

  it('an outage on the endpoint past its retries moves the buffered work to the next hop at once', async () => {
    pinChain();
    recordQuotaExhausted('gemini', 'Daily limit reached');
    const session = makeSession();
    const seen: Array<string | null | undefined> = [];
    const routes = buildRoutes(session, {
      gemini: async () => {},
      compat: async (s) => {
        seen.push(s.observerChainEntry);
        if (s.observerChainEntry === 'proxy') {
          s.abortReason = 'transport:transient';
          s.abortController.abort();
          throw new ClassifiedProviderError('Fallback endpoint "proxy" network error: connection refused', { kind: 'transient', cause: null });
        }
        await hang();
      },
    });

    await routes.ensureGeneratorRunning(session.sessionDbId, 'observation');
    await session.generatorPromise;
    await nextTick();
    await nextTick();
    expect(getQuotaCooldown('chain:proxy')?.window).toBe('unavailable');
    expect(seen).toEqual(['proxy', 'vllm']);
    clearTimeout(session.scheduledResumeTimer);
  });

  it('a running endpoint generator switches back to the recovered primary at its next boundary', async () => {
    pinChain();
    recordQuotaExhausted('gemini', 'Daily limit reached');
    const session = makeSession();
    const routes = buildRoutes(session, {
      gemini: async () => { await hang(); },
      compat: async () => { await hang(); },
    });
    await routes.ensureGeneratorRunning(session.sessionDbId, 'observation');
    await nextTick();
    expect(session.observerChainEntry).toBe('proxy');

    // Another endpoint of the same provider is a different route.
    recordQuotaExhausted('chain:proxy', 'x', 'rate_limit');
    await routes.ensureGeneratorRunning(session.sessionDbId, 'observation');
    // proxy is held: dispatch passed over the hop this run is on, so no switch.
    expect(session.providerSwitchPending).toBe(false);

    resetQuotaCooldownsForTesting();
    await routes.ensureGeneratorRunning(session.sessionDbId, 'observation');
    expect(session.providerSwitchPending).toBe(true);
  });
});
