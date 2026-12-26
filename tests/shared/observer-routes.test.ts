import { describe, expect, it } from 'bun:test';
import {
  decideObserverRoute,
  matchesGlob,
  observerRoutesAreOff,
  parseObserverRoutes,
} from '../../src/shared/observer-routes.js';
import { isRouteBreakerKey, routeChainEntry, routeOfChainEntry, runBreakerKey } from '../../src/shared/observer-fallbacks.js';
import { observerRoutesCheck } from '../../src/npx-cli/commands/doctor.js';

const ENDPOINT = { name: 'local', base_url: 'http://127.0.0.1:18000/v1', model: 'example-model' };
const LAB = { name: 'lab', session_models: ['lab/*', '*experimental*'], endpoints: [ENDPOINT] };
const SANDBOX = { name: 'sandbox', projects: ['acme/sandbox*'], endpoints: [{ ...ENDPOINT, name: 'other' }] };

const decide = (raw: unknown, signals: Parameters<typeof decideObserverRoute>[1]) => decideObserverRoute(raw, signals);

describe('CLAUDE_MEM_OBSERVER_ROUTES matching', () => {
  it('is off when empty and then matches nothing', () => {
    for (const raw of [undefined, null, '', '  ', []]) {
      expect(observerRoutesAreOff(raw)).toBe(true);
      expect(decide(raw, { sessionModels: ['lab/one'], projects: ['acme/sandbox'] })).toEqual({ kind: 'none' });
    }
  });

  it('reads an array and the same array as a JSON string', () => {
    for (const raw of [[LAB], JSON.stringify([LAB])]) {
      const [route] = parseObserverRoutes(raw);
      expect(route).toMatchObject({ name: 'lab', error: null, sessionModels: LAB.session_models, projects: [] });
      expect(route.endpoints).toEqual([{ kind: 'endpoint', name: 'local', baseUrl: ENDPOINT.base_url, model: 'example-model', key: { source: 'none' } }]);
    }
  });

  it('matches model globs without regard to case or a trailing [1m]', () => {
    for (const model of ['lab/one', 'LAB/One', 'lab/one[1m]', 'lab/deep/two[1M]', 'vendor/some-Experimental-model']) {
      expect(decide([LAB], { sessionModels: [model] })).toEqual({ kind: 'route', name: 'lab', by: 'session_model' });
    }
    expect(decide([{ ...LAB, session_models: ['Lab/One[1m]'] }], { sessionModels: ['lab/one'] }).kind).toBe('route');
    for (const model of ['claude-sonnet-5', 'collab/one', 'lab']) {
      expect(decide([LAB], { sessionModels: [model] })).toEqual({ kind: 'none' });
    }
  });

  it('matches when any one of the session models does', () => {
    expect(decide([LAB], { sessionModels: ['claude-sonnet-5', 'lab/one'] }).kind).toBe('route');
  });

  it('matches on the project alone, and either list is enough', () => {
    expect(decide([SANDBOX], { projects: ['Acme/Sandbox-2'] })).toEqual({ kind: 'route', name: 'sandbox', by: 'project' });
    const both = [{ ...LAB, projects: ['acme/sandbox'] }];
    expect(decide(both, { sessionModels: ['claude-sonnet-5'], projects: ['acme/sandbox'] }).kind).toBe('route');
    expect(decide(both, { sessionModels: ['lab/one'], projects: ['acme/site'] }).kind).toBe('route');
  });

  it('takes the first matching route', () => {
    expect(decide([SANDBOX, LAB], { sessionModels: ['lab/one'], projects: ['acme/sandbox'] })).toMatchObject({ name: 'sandbox' });
    expect(decide([LAB, SANDBOX], { sessionModels: ['lab/one'], projects: ['acme/sandbox'] })).toMatchObject({ name: 'lab' });
  });

  it('treats regular expression characters in a glob as text', () => {
    expect(matchesGlob('a.b*(c)', 'a.b--(c)')).toBe(true);
    expect(matchesGlob('a.b', 'axb')).toBe(false);
    expect(matchesGlob('model-?', 'model-7')).toBe(true);
  });
});

describe('a session flagged by hand', () => {
  it('wins over the globs and the saved route', () => {
    expect(decide([LAB, SANDBOX], { flag: ' Sandbox ', saved: 'lab', sessionModels: ['lab/one'] }))
      .toEqual({ kind: 'route', name: 'sandbox', by: 'flag' });
  });

  it('reaches a route that has no globs, which nothing else does', () => {
    const manual = [{ name: 'manual', endpoints: [ENDPOINT] }];
    expect(decide(manual, { flag: 'manual' })).toMatchObject({ kind: 'route', name: 'manual' });
    expect(decide(manual, { sessionModels: ['lab/one'], projects: ['acme/sandbox'] })).toEqual({ kind: 'none' });
  });

  it('is blocked by a name no route has, also with the setting empty', () => {
    for (const raw of [[LAB], '']) {
      expect(decide(raw, { flag: 'typo', sessionModels: ['claude-sonnet-5'] })).toEqual({
        kind: 'blocked', name: null, reason: 'CLAUDE_MEM_OBSERVER_ROUTE "typo" is not a route in CLAUDE_MEM_OBSERVER_ROUTES',
      });
    }
  });

  it('keeps an already routed session on its route when the name is unknown', () => {
    expect(decide([LAB], { flag: 'typo', saved: 'lab' })).toEqual({ kind: 'route', name: 'lab', by: 'saved', unknownFlag: 'typo' });
  });
});

describe('a session that already matched', () => {
  it('stays on its route whatever model it runs now', () => {
    expect(decide([SANDBOX, LAB], { saved: 'lab', sessionModels: ['claude-sonnet-5'], projects: ['acme/sandbox'] }))
      .toEqual({ kind: 'route', name: 'lab', by: 'saved' });
  });

  it('is blocked, not released, when its route is gone', () => {
    for (const raw of [[SANDBOX], '']) {
      expect(decide(raw, { saved: 'lab', sessionModels: ['claude-sonnet-5'] })).toMatchObject({ kind: 'blocked', name: 'lab' });
    }
  });
});

describe('invalid configuration', () => {
  it('blocks every session when the value is not a list', () => {
    for (const raw of ['{not json', '{"name":"lab"}', { name: 'lab' }, 7]) {
      const decision = decide(raw, { sessionModels: ['claude-sonnet-5'] });
      expect(decision.kind).toBe('blocked');
      expect(decision.kind === 'blocked' && decision.reason).toContain('CLAUDE_MEM_OBSERVER_ROUTES');
    }
  });

  it('blocks the sessions a route matches when its endpoints are unusable, and only those', () => {
    const cases: unknown[] = [
      undefined, [], [{ ...ENDPOINT, base_url: 'nope' }], [{ ...ENDPOINT, apiKey: 'x' }], [{ name: 'claude', provider: 'claude' }],
    ];
    for (const endpoints of cases) {
      const raw = [{ ...LAB, endpoints }];
      const decision = decide(raw, { sessionModels: ['lab/one'] });
      expect(decision).toMatchObject({ kind: 'blocked', name: 'lab' });
      expect(decision.kind === 'blocked' && decision.reason).toContain('route "lab"');
      expect(decide(raw, { sessionModels: ['claude-sonnet-5'] })).toEqual({ kind: 'none' });
    }
  });

  it('blocks every session no earlier route took when a matcher cannot be read', () => {
    for (const broken of [
      { name: 'x', session_model: ['lab/*'], endpoints: [ENDPOINT] },
      { name: 'x', session_models: 'lab/*', endpoints: [ENDPOINT] },
      { name: 'x', session_models: [''], endpoints: [ENDPOINT] },
      { name: 'x', projects: [3], endpoints: [ENDPOINT] },
      'lab',
    ]) {
      expect(decide([SANDBOX, broken], { projects: ['acme/sandbox'] })).toMatchObject({ kind: 'route', name: 'sandbox' });
      expect(decide([SANDBOX, broken], { sessionModels: ['claude-sonnet-5'], projects: ['acme/site'] }).kind).toBe('blocked');
    }
  });

  it('blocks the sessions of a route with a bad or repeated name', () => {
    expect(decide([{ ...LAB, name: 'Lab 1' }], { sessionModels: ['lab/one'] })).toMatchObject({ kind: 'blocked', name: null });
    const repeated = [SANDBOX, { ...LAB, name: 'sandbox' }];
    expect(decide(repeated, { sessionModels: ['lab/one'] })).toMatchObject({ kind: 'blocked', name: null });
  });

  it('never puts a key in the reason', () => {
    const decision = decide([{ ...LAB, endpoints: [{ ...ENDPOINT, api_key: 'sk-secret-value', api_key_env: 'K' }] }], { sessionModels: ['lab/one'] });
    expect(JSON.stringify(decision)).not.toContain('sk-secret-value');
  });
});

describe('route names on a run', () => {
  it('has a breaker key no fallback entry can have', () => {
    expect(routeOfChainEntry(routeChainEntry('lab'))).toBe('lab');
    expect(routeOfChainEntry('lab')).toBeNull();
    expect(routeOfChainEntry(null)).toBeNull();
    expect(isRouteBreakerKey(runBreakerKey('openai-compatible', routeChainEntry('lab')))).toBe(true);
    expect(isRouteBreakerKey('chain:lab')).toBe(false);
  });
});

describe('the doctor line', () => {
  const lab = { name: 'lab', session_models: ['lab/*'], endpoints: [{ name: 'first', base_url: 'http://127.0.0.1:1/v1', model: 'm', api_key_env: 'ROUTE_TEST_KEY' }] };

  it('lists the routes, and warns about a missing key or a broken route without showing a key or URL', () => {
    expect(observerRoutesCheck('')).toBeNull();
    const fine = observerRoutesCheck([lab], { ROUTE_TEST_KEY: 'a-secret' });
    expect(fine).toMatchObject({ status: 'ok', detail: 'lab: first (m)' });

    const keyless = observerRoutesCheck([lab], {});
    expect(keyless?.status).toBe('warn');
    expect(keyless?.detail).toContain('route "lab" endpoint "first" has no readable key');
    expect(keyless?.detail).not.toContain('127.0.0.1');

    expect(observerRoutesCheck([{ ...lab, endpoints: [] }])).toMatchObject({ status: 'warn', detail: expect.stringContaining('needs at least one endpoint') });
  });
});
