import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import express from 'express';
import type { Server } from 'http';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { ModeManager } from '../../src/services/domain/ModeManager.js';
import { SessionManager } from '../../src/services/worker/SessionManager.js';
import { OpenAICompatProvider } from '../../src/services/worker/OpenAICompatProvider.js';
import { SessionCompletionHandler } from '../../src/services/worker/session/SessionCompletionHandler.js';
import { SessionRoutes } from '../../src/services/worker/http/routes/SessionRoutes.js';
import { setIngestContext } from '../../src/services/worker/http/shared.js';
import { ObserverQueueDrainer, feedObserverQueueEntry } from '../../src/services/worker/observer-queue-drain.js';
import { quotaServingProvider, resetQuotaFallbackStateForTesting, routeAroundUnservableProvider } from '../../src/services/worker/provider-dispatch.js';
import { ObserverInputQueue } from '../../src/shared/observer-input-queue.js';
import { recordQuotaExhausted, resetQuotaCooldownsForTesting } from '../../src/shared/quota-cooldown.js';
import { SettingsDefaultsManager } from '../../src/shared/SettingsDefaultsManager.js';
import { logger } from '../../src/utils/logger.js';

/**
 * CLAUDE_MEM_OBSERVER_ROUTES end to end inside one process: hook payloads over
 * HTTP, the real session routes, buffer, durable queue, database and provider,
 * and fake endpoints on 127.0.0.1. What matters is which endpoint saw what.
 */
const OBSERVATION = '<observation><type>discovery</type><title>noted</title><narrative>noted</narrative><facts><fact>noted</fact></facts></observation>';
const SUMMARY = '<summary><request>asked</request><investigated>read</investigated><learned>learned</learned><completed>done</completed><next_steps>none</next_steps></summary>';

interface Fake {
  url: string;
  models: string[];
  bodies: string[];
  /** Null answers normally. */
  respond: ((body: string) => Response | Promise<Response>) | null;
}

const originalLoad = SettingsDefaultsManager.loadFromFile;
let root: string;
let store: SessionStore;
let queue: ObserverInputQueue;
let settings: Record<string, unknown>;
let endpoints: Array<ReturnType<typeof Bun.serve>>;
let workers: Array<{ server: Server; manager: SessionManager }>;
let normal: Fake;
let lab: Fake;
let spare: Fake;
let log: Array<{ level: string; line: string }>;
let spies: Array<{ mockRestore(): void }>;
let endHeldRun = () => {};

function reply(content: string, model: string): Response {
  return Response.json({
    model,
    choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
}

function fakeEndpoint(): Fake {
  const fake: Fake = { url: '', models: [], bodies: [], respond: null };
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const body = await request.text();
      const parsed = JSON.parse(body) as { model: string; messages: Array<{ content: string }> };
      fake.models.push(parsed.model);
      fake.bodies.push(body);
      if (fake.respond) return fake.respond(body);
      const last = JSON.stringify(parsed.messages.at(-1));
      return reply(/<summary>|PROGRESS SUMMARY/i.test(last) ? SUMMARY : OBSERVATION, parsed.model);
    },
  });
  endpoints.push(server);
  fake.url = `http://127.0.0.1:${server.port}/v1`;
  return fake;
}

const route = (overrides: Record<string, unknown> = {}) => ({
  name: 'lab',
  session_models: ['lab/*', '*sandbox*'],
  endpoints: [
    { name: 'first', base_url: lab.url, model: 'route-model' },
    { name: 'second', base_url: spare.url, model: 'route-spare' },
  ],
  ...overrides,
});

const useRoutes = (...routes: unknown[]) => { settings.CLAUDE_MEM_OBSERVER_ROUTES = JSON.stringify(routes); };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'cm-routes-'));
  store = new SessionStore(':memory:');
  queue = new ObserverInputQueue(join(root, 'q'));
  endpoints = [];
  workers = [];
  log = [];
  normal = fakeEndpoint();
  lab = fakeEndpoint();
  spare = fakeEndpoint();
  settings = {
    ...SettingsDefaultsManager.getAllDefaults(),
    CLAUDE_MEM_PROVIDER: 'openai-compatible',
    CLAUDE_MEM_OPENAI_COMPAT_PRESET: 'custom',
    CLAUDE_MEM_OPENAI_COMPAT_BASE_URL: normal.url,
    CLAUDE_MEM_OPENAI_COMPAT_MODEL: 'normal-model',
    CLAUDE_MEM_OPENAI_COMPAT_API_KEY: 'fixture-key',
    // Every other way out of an unavailable provider ends on the normal endpoint here.
    CLAUDE_MEM_OBSERVER_FALLBACKS: JSON.stringify([{ name: 'ordinary', base_url: normal.url, model: 'ordinary-fallback' }]),
    CLAUDE_MEM_OBSERVER_REFUSAL_FALLBACKS: JSON.stringify([{ name: 'refusals', base_url: normal.url, model: 'refusal-fallback' }]),
    CLAUDE_MEM_FOLDER_CLAUDEMD_ENABLED: 'false',
    CLAUDE_MEM_TIER_ROUTING_ENABLED: 'false',
    CLAUDE_MEM_CHROMA_ENABLED: 'false',
  };
  SettingsDefaultsManager.loadFromFile = (() => settings) as typeof originalLoad;
  ModeManager.getInstance().loadMode('code');
  resetQuotaCooldownsForTesting();
  resetQuotaFallbackStateForTesting();
  spies = (['debug', 'info', 'warn', 'error', 'success', 'failure'] as const).map(level =>
    spyOn(logger, level).mockImplementation(((component: string, message: string, ...rest: unknown[]) => {
      log.push({ level, line: `${component} ${message} ${rest.map(part => (part instanceof Error ? part.message : JSON.stringify(part))).join(' ')}` });
    }) as never));
});

afterEach(async () => {
  endHeldRun();
  for (const { server, manager } of workers) {
    server.close();
    await manager.shutdownAll().catch(() => {});
  }
  for (const endpoint of endpoints) endpoint.stop(true);
  SettingsDefaultsManager.loadFromFile = originalLoad;
  for (const spy of spies) spy.mockRestore();
  resetQuotaCooldownsForTesting();
  resetQuotaFallbackStateForTesting();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

/** One worker lifetime over the same database and durable queue. */
async function bootWorker() {
  const dbManager = {
    getSessionStore: () => store,
    getSessionById: (id: number) => store.getSessionById(id),
    getChromaSync: () => null,
    getCloudSync: () => null,
  } as never;
  const manager = new SessionManager(dbManager, undefined, queue);
  const broadcaster = new Proxy({}, { get: () => () => {} }) as never;
  const unused = { startSession: async () => { throw new Error('a routed test must not start this provider'); } } as never;
  const routes = new SessionRoutes(
    manager, dbManager, unused, unused, unused, broadcaster, {} as never,
    new SessionCompletionHandler(manager, broadcaster, dbManager), undefined,
    new OpenAICompatProvider(dbManager, manager),
  );
  setIngestContext({
    sessionManager: manager, dbManager, eventBroadcaster: broadcaster,
    ensureGeneratorRunning: (id, source) => routes.ensureGeneratorRunning(id, source),
  });
  const app = express();
  app.use(express.json());
  routes.setupRoutes(app);
  const server = await new Promise<Server>(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  workers.push({ server, manager });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const post = async (path: string, body: Record<string, unknown>) => {
    const response = await fetch(`${base}${path}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  let toolUses = 0;
  return {
    manager,
    routes,
    prompt: (session: string, extra: Record<string, unknown> = {}) => post('/api/sessions/init', {
      contentSessionId: session, project: 'demo', prompt: `prompt of ${session} ${toolUses++}`, platformSource: 'claude', ...extra,
    }),
    tool: (session: string, secret: string, extra: Record<string, unknown> = {}) => post('/api/sessions/observations', {
      contentSessionId: session, platformSource: 'claude', tool_name: 'Read', tool_input: { file_path: 'a.ts' },
      tool_response: secret, tool_use_id: `${session}-${toolUses++}`, cwd: '/workspace/demo', ...extra,
    }),
    stop: (session: string, extra: Record<string, unknown> = {}) => post('/api/sessions/summarize', {
      contentSessionId: session, platformSource: 'claude', last_assistant_message: `closing words of ${session}`, ...extra,
    }),
    session: (content: string) => manager.getSession(rowOf(content).id)!,
    drain: () => new ObserverQueueDrainer({
      queue, isLive: key => manager.isDurableInputLive(key), hasRoom: () => manager.hasBufferRoom(),
      captureEnabled: () => true, feed: feedObserverQueueEntry, now: () => Date.now() + 60_000,
    }).drainOnce(),
  };
}

const rowOf = (session: string) => store.db
  .query('SELECT id, observer_route FROM sdk_sessions WHERE content_session_id = ?').get(session) as { id: number; observer_route: string | null };

async function until(what: string, done: () => boolean | Promise<boolean>, ms = 4_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for: ${what}\n${log.map(entry => `${entry.level} ${entry.line}`).join('\n').slice(-4_000)}`);
    await Bun.sleep(10);
  }
}
/** Long enough for a send that should not happen to happen. */
const settle = () => Bun.sleep(150);
const queued = async () => (await queue.index()).length;
const lines = (level: string, text: string) => log.filter(entry => entry.level === level && entry.line.includes(text));

const LAB = { sessionModels: ['Lab/Big-Model[1m]'] };

describe('a session on an observer route', () => {
  it('sends its observations and its summary to the route only', async () => {
    useRoutes(route());
    const worker = await bootWorker();
    await worker.prompt('s1', LAB);
    await worker.tool('s1', 'secret-one', LAB);
    await until('the observation to be stored', async () => lab.bodies.length === 1 && await queued() === 0);
    await worker.stop('s1', LAB);
    await until('the summary to be stored', async () => lab.bodies.length === 2 && await queued() === 0);

    expect(lab.models).toEqual(['route-model', 'route-model']);
    expect(normal.bodies).toEqual([]);
    expect(spare.bodies).toEqual([]);
    expect(rowOf('s1').observer_route).toBe('lab');
    expect((store.db.query('SELECT COUNT(*) AS n FROM observations').get() as { n: number }).n).toBe(1);
    expect((store.db.query('SELECT COUNT(*) AS n FROM session_summaries').get() as { n: number }).n).toBe(1);
  });

  it('logs the route, endpoint and model of a batch, and none of its content', async () => {
    useRoutes(route());
    const worker = await bootWorker();
    await worker.prompt('s1', LAB);
    await worker.tool('s1', 'secret-one', LAB);
    await until('the answer', () => lines('info', 'Observer route answered').length === 1);
    const [answered] = lines('info', 'Observer route answered');
    expect(answered.line).toContain('"route":"lab"');
    expect(answered.line).toContain('"endpoint":"first"');
    expect(answered.line).toContain('"model":"route-model"');
    expect(answered.line).toContain('"kind":"observation"');
    expect(log.filter(entry => entry.level !== 'debug' && entry.line.includes('secret-one'))).toEqual([]);
  });

  it('tries the next endpoint after an error, a refusal or an empty reply', async () => {
    useRoutes(route());
    const worker = await bootWorker();
    await worker.prompt('s1', LAB);
    const failures = [
      () => Response.json({ error: { message: 'down' } }, { status: 503 }),
      () => Response.json({ error: { message: 'claude refusal (cyber)' } }, { status: 400 }),
      () => reply('', 'route-model'),
    ];
    for (const [index, respond] of failures.entries()) {
      lab.respond = respond;
      await worker.tool('s1', `secret-${index}`, LAB);
      await until(`answer ${index}`, async () => spare.bodies.length === index + 1 && await queued() === 0);
    }
    expect(spare.models).toEqual(['route-spare', 'route-spare', 'route-spare']);
    expect(lab.bodies).toHaveLength(3);
    expect(normal.bodies).toEqual([]);
  });

  it('keeps the work queued when every endpoint fails, and never tries another provider', async () => {
    useRoutes(route());
    lab.respond = () => Response.json({ error: { message: 'quoting secret-one back' } }, { status: 503 });
    spare.respond = () => Response.json({ error: { message: 'claude refusal (cyber)' } }, { status: 400 });
    const worker = await bootWorker();
    await worker.prompt('s1', LAB);
    await worker.tool('s1', 'secret-one', LAB);
    await until('the failed pass', () => spare.bodies.length === 1 && worker.session('s1').generatorPromise === null);
    await settle();
    expect(await queued()).toBe(1);
    expect(lab.bodies).toHaveLength(1);
    expect(spare.bodies).toHaveLength(1);
    expect(normal.bodies).toEqual([]);
    expect(log.filter(entry => entry.level !== 'debug' && entry.line.includes('quoting secret-one'))).toEqual([]);
  });

  it.each([
    ['a refused key', () => Response.json({ error: { message: 'no' } }, { status: 401 })],
    ['a spent quota', () => Response.json({ error: { message: 'insufficient_quota', code: 'insufficient_quota' } }, { status: 402 })],
  ])('holds back only the routed sessions when its endpoints report %s', async (_name, respond) => {
    useRoutes(route());
    lab.respond = respond;
    spare.respond = respond;
    const worker = await bootWorker();
    await worker.prompt('s1', LAB);
    await worker.tool('s1', 'secret-one', LAB);
    await until('the failed pass', () => spare.bodies.length === 1 && worker.session('s1')?.generatorPromise == null);
    await worker.tool('s1', 'secret-two', LAB);
    await settle();
    expect(normal.bodies).toEqual([]);
    expect(await queued()).toBe(2);

    await worker.prompt('s2');
    await worker.tool('s2', 'ordinary-work');
    await until('the ordinary session', () => normal.bodies.length === 1);
    expect(normal.models).toEqual(['normal-model']);
    expect(normal.bodies[0]).toContain('ordinary-work');
    expect(normal.bodies[0]).not.toContain('secret');
  });
});

describe('which sessions are routed', () => {
  it('routes by the flag of the session, over the globs of an earlier route', async () => {
    useRoutes(
      route({ name: 'globs', endpoints: [{ name: 'g', base_url: spare.url, model: 'globs-model' }] }),
      route({ name: 'manual', session_models: [], endpoints: [{ name: 'm', base_url: lab.url, model: 'manual-model' }] }),
    );
    const worker = await bootWorker();
    await worker.prompt('s1', { ...LAB, observerRoute: 'manual' });
    await worker.tool('s1', 'secret-one', { ...LAB, observerRoute: 'manual' });
    await until('the answer', () => lab.bodies.length === 1);
    expect(lab.models).toEqual(['manual-model']);
    expect([...spare.bodies, ...normal.bodies]).toEqual([]);
  });

  it('withholds a session whose flag names no route, with an error in the log', async () => {
    useRoutes(route());
    const worker = await bootWorker();
    await worker.prompt('s1', { observerRoute: 'typo' });
    await worker.tool('s1', 'secret-one', { observerRoute: 'typo' });
    await worker.stop('s1', { observerRoute: 'typo' });
    await settle();
    expect([...normal.bodies, ...lab.bodies, ...spare.bodies]).toEqual([]);
    expect(await queued()).toBe(2);
    expect(lines('error', '"typo" is not a route')).toHaveLength(1);
  });

  it('withholds a flagged session while no route is configured at all', async () => {
    const worker = await bootWorker();
    await worker.prompt('s1', { observerRoute: 'lab' });
    await worker.tool('s1', 'secret-one', { observerRoute: 'lab' });
    await settle();
    expect(normal.bodies).toEqual([]);
    expect(await queued()).toBe(1);
    expect(lines('error', '"lab" is not a route')).toHaveLength(1);
  });

  it('withholds every session that an unreadable setting might have meant', async () => {
    settings.CLAUDE_MEM_OBSERVER_ROUTES = '[{"name": "lab"';
    const worker = await bootWorker();
    await worker.prompt('s1');
    await worker.tool('s1', 'secret-one');
    await settle();
    expect(normal.bodies).toEqual([]);
    expect(await queued()).toBe(1);
    expect(lines('error', 'not valid JSON')).toHaveLength(1);
  });

  it('withholds only the matching sessions of a route with a broken endpoint, and sends them once it is fixed', async () => {
    useRoutes(route({ endpoints: [{ name: 'first', base_url: 'not a url', model: 'm' }] }));
    const worker = await bootWorker();
    await worker.prompt('s1', LAB);
    await worker.tool('s1', 'secret-one', LAB);
    await worker.prompt('s2', { sessionModels: ['plain-model'] });
    await worker.tool('s2', 'ordinary-work', { sessionModels: ['plain-model'] });
    await until('the ordinary session', async () => normal.bodies.length === 1 && await queued() === 1);
    expect(normal.bodies[0]).not.toContain('secret');

    useRoutes(route());
    await worker.drain();
    await until('the withheld work', async () => lab.bodies.length === 1 && await queued() === 0);
    expect(lab.bodies[0]).toContain('secret-one');
    expect(normal.bodies).toHaveLength(1);
  });

  it('changes nothing while the setting is empty', async () => {
    const worker = await bootWorker();
    await worker.prompt('s1', LAB);
    await worker.tool('s1', 'work', LAB);
    await until('the answer', async () => normal.bodies.length === 1 && await queued() === 0);
    expect(normal.models).toEqual(['normal-model']);
    expect(rowOf('s1').observer_route).toBeNull();
    expect(log.filter(entry => /observer route/i.test(entry.line))).toEqual([]);
  });

  it('refuses a malformed signal instead of dropping it, so the event stays with its hook', async () => {
    useRoutes(route());
    const worker = await bootWorker();
    expect((await worker.tool('s1', 'secret-one', { sessionModels: 'lab/big-model' })).status).toBe(400);
    await settle();
    expect(normal.bodies).toEqual([]);
  });
});

describe('a session that changes model', () => {
  it('leaves the normal model at the first routed event and never returns to it', async () => {
    useRoutes(route());
    const worker = await bootWorker();
    await worker.prompt('s1', { sessionModels: ['plain-model'] });
    await worker.tool('s1', 'ordinary-work', { sessionModels: ['plain-model'] });
    await until('the ordinary batch', async () => normal.bodies.length === 1 && await queued() === 0);

    await worker.prompt('s1', LAB);
    await worker.tool('s1', 'secret-one', LAB);
    await until('the routed batch', async () => lab.bodies.length === 1 && await queued() === 0);

    await worker.prompt('s1', { sessionModels: ['plain-model'] });
    await worker.tool('s1', 'later-work', { sessionModels: ['plain-model'] });
    await until('the later batch', async () => lab.bodies.length === 2 && await queued() === 0);
    expect(normal.bodies).toHaveLength(1);
    expect(normal.bodies[0]).not.toContain('secret');
  });

  it('takes work already waiting behind a normal batch to the route with it', async () => {
    useRoutes(route());
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    normal.respond = async () => { await held; return reply(OBSERVATION, 'normal-model'); };
    const worker = await bootWorker();
    await worker.prompt('s1');
    await worker.tool('s1', 'ordinary-work');
    await until('the normal request', () => normal.bodies.length === 1);
    await worker.tool('s1', 'waiting-work');
    await worker.tool('s1', 'secret-one', LAB);
    release();
    await until('the routed batch', async () => lab.bodies.length > 0 && await queued() === 0);
    await settle();
    expect(normal.bodies).toHaveLength(1);
    expect(lab.bodies.join()).toContain('waiting-work');
    expect(lab.bodies.join()).toContain('secret-one');
  });

  it('stays on its route in the next worker', async () => {
    useRoutes(route());
    const first = await bootWorker();
    await first.prompt('s1', LAB);
    await first.tool('s1', 'secret-one', LAB);
    await until('the routed batch', async () => lab.bodies.length === 1 && await queued() === 0);

    const second = await bootWorker();
    await second.tool('s1', 'secret-two', { sessionModels: ['plain-model'] });
    await until('the batch of the next worker', async () => lab.bodies.length === 2 && await queued() === 0);
    expect(normal.bodies).toEqual([]);
  });

  it('is withheld when its route has been removed from the setting', async () => {
    useRoutes(route());
    const worker = await bootWorker();
    await worker.prompt('s1', LAB);
    settings.CLAUDE_MEM_OBSERVER_ROUTES = '';
    await worker.tool('s1', 'secret-one');
    await settle();
    expect([...normal.bodies, ...lab.bodies]).toEqual([]);
    expect(await queued()).toBe(1);
    expect(lines('error', 'belongs to route "lab"')).toHaveLength(1);
  });

  it('carries the signals of queued work through a worker restart', async () => {
    useRoutes(route());
    // Written by a hook while no worker was up: only the payload knows the model.
    queue.write('observation', {
      contentSessionId: 's9', platformSource: 'claude', toolName: 'Read', cwd: '/workspace/demo',
      toolInput: { file_path: 'a.ts' }, toolResponse: 'secret-one', toolUseId: 't9', ...LAB,
    });
    const worker = await bootWorker();
    await worker.drain();
    await until('the queued batch', async () => lab.bodies.length === 1 && await queued() === 0);
    expect(normal.bodies).toEqual([]);
  });
});

describe('a run that is not on the session\'s route', () => {
  async function routedMidRun() {
    useRoutes(route());
    const worker = await bootWorker();
    await worker.prompt('s1');
    const session = worker.session('s1');
    // A run on the normal model, held here so nothing else ends it.
    session.generatorPromise = new Promise(resolve => { endHeldRun = resolve; });
    session.currentProvider = 'openai-compatible';
    session.observerChainEntry = null;
    worker.manager.queueObservation(session.sessionDbId, { tool_name: 'Read', tool_input: {}, tool_response: 'x', prompt_number: 1 });
    return { worker, session };
  }

  it('may not extend its batch', async () => {
    const { worker, session } = await routedMidRun();
    session.observerRoute = 'lab';
    expect(worker.manager.claimNextObservation(session.sessionDbId, () => true)).toBeNull();
    session.observerChainEntry = 'route/lab';
    expect(worker.manager.claimNextObservation(session.sessionDbId, () => true)).not.toBeNull();
  });

  it('ends at the message boundary without claiming the message', async () => {
    const { worker, session } = await routedMidRun();
    session.observerRoute = 'lab';
    const next = await worker.manager.getMessageIterator(session.sessionDbId).next();
    expect(next.done).toBe(true);
    expect(session.abortReason).toBe('provider_switch:boundary');
    expect(session.claimedMessageIds).toEqual([]);
    expect(worker.manager.getMessageBuffer().getPendingCount(session.sessionDbId)).toBe(1);
  });

  it('is told to switch even while its own provider is in a cooldown', async () => {
    const { worker, session } = await routedMidRun();
    recordQuotaExhausted('openai-compatible', 'spent');
    session.observerRouting = { sessionModels: new Set(['lab/x']), blocked: null, logged: new Set() };
    await worker.routes.ensureGeneratorRunning(session.sessionDbId, 'test');
    expect(session.observerRoute).toBe('lab');
    expect(session.providerSwitchPending).toBe(true);
  });
});

describe('the breaker of a route', () => {
  it('has no stand-in, whatever fallbacks are configured', () => {
    for (const [breaker, standIn] of [['openai-compatible', true], ['chain:route/lab', false]] as const) {
      recordQuotaExhausted(breaker, 'spent');
      expect(routeAroundUnservableProvider(breaker, 'spent', 'rate_limit', undefined, { platformSource: 'claude' }) !== null).toBe(standIn);
      expect(quotaServingProvider(breaker) !== null).toBe(standIn);
    }
  });
});

describe('two sessions at once', () => {
  it('never share a request between a routed session and an ordinary one', async () => {
    useRoutes(route());
    settings.CLAUDE_MEM_OPENAI_COMPAT_OBSERVATION_BATCH_SIZE = '8';
    const worker = await bootWorker();
    await worker.prompt('s1', LAB);
    await worker.prompt('s2');
    for (let turn = 0; turn < 4; turn++) {
      await worker.tool('s1', `secret-${turn}`, LAB);
      await worker.tool('s2', `ordinary-${turn}`);
    }
    await until('both queues to empty', async () => await queued() === 0);
    expect(lab.bodies.join()).toContain('secret-3');
    expect(normal.bodies.join()).toContain('ordinary-3');
    expect(lab.bodies.join()).not.toContain('ordinary-');
    expect(normal.bodies.join()).not.toContain('secret-');
  });
});

describe('the Telegram wrap-up', () => {
  const format = (worker: Awaited<ReturnType<typeof bootWorker>>, observerRoute?: string) =>
    (worker.routes as unknown as { formatTelegramWrapup(input: unknown): Promise<string> }).formatTelegramWrapup({
      sessionDbId: 4_242, contentSessionId: 'gone', project: 'demo', platformSource: 'claude', summaryText: 'secret summary',
      ...(observerRoute ? { observerRoute } : {}),
    });

  it('of a session no longer in memory goes to its saved route', async () => {
    useRoutes(route());
    lab.respond = () => reply('wrapped', 'route-model');
    expect(await format(await bootWorker(), 'lab')).toBe('wrapped');
    expect(lab.bodies[0]).toContain('secret summary');
    expect(normal.bodies).toEqual([]);
  });

  it('is withheld when that route is gone', async () => {
    await expect(format(await bootWorker(), 'lab')).rejects.toThrow('withheld');
    expect(normal.bodies).toEqual([]);
  });
});
