import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionSearch } from '../../src/services/sqlite/SessionSearch.js';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { FormattingService } from '../../src/services/worker/FormattingService.js';
import { SearchManager } from '../../src/services/worker/SearchManager.js';
import { TimelineService } from '../../src/services/worker/TimelineService.js';

/**
 * What a session is shown without asking (CLAUDE_MEM_OBSERVER_ROUTES): real
 * routes, store and context reader in one child process with its own data dir.
 * The routed notes are the newest, and more of them than any limit asks for, so
 * a filter applied after the limit would leave the normal reader with nothing.
 */
const child = `
  import express from 'express';
  import { join } from 'node:path';
  import { ModeManager } from './src/services/domain/ModeManager.ts';
  import { SessionStore } from './src/services/sqlite/SessionStore.ts';
  import { SessionSearch } from './src/services/sqlite/SessionSearch.ts';
  import { SearchManager } from './src/services/worker/SearchManager.ts';
  import { FormattingService } from './src/services/worker/FormattingService.ts';
  import { TimelineService } from './src/services/worker/TimelineService.ts';
  import { SearchRoutes } from './src/services/worker/http/routes/SearchRoutes.ts';
  import { DataRoutes } from './src/services/worker/http/routes/DataRoutes.ts';
  import { ContextCacheService } from './src/services/worker/ContextCacheService.ts';
  import { ContextReadWorkerClient } from './src/services/context/ContextReadWorkerClient.ts';
  import { loadSessionStartContext } from './src/services/worker/session/recycle-conversation.ts';
  import { contextCacheKeys, readContextCache } from './src/shared/context-cache.ts';

  const directory = process.env.CLAUDE_MEM_DATA_DIR;
  ModeManager.getInstance().loadMode('code');
  const store = new SessionStore(join(directory, 'claude-mem.db'));
  let at = Date.now() - 1_000_000;
  function session(name, route, notes) {
    const id = store.createSDKSession('host-' + name, 'app', 'ask of ' + name, undefined, 'claude');
    store.ensureMemorySessionIdRegistered(id, 'memory-' + name);
    if (route) store.setSessionObserverRoute(id, route);
    for (let i = 0; i < notes; i++) {
      store.storeObservation('memory-' + name, 'app', { type: 'discovery', title: 'NOTE_' + name + '_' + i, subtitle: null, facts: [],
        narrative: 'importer retry budget of ' + name, concepts: ['how-it-works'], files_read: ['src/importer.ts'], files_modified: [] }, 1, 0, at += 1000);
    }
    store.storeSummary('memory-' + name, 'app', { request: 'SUMMARY_' + name, investigated: 'x', learned: 'x', completed: 'x', next_steps: 'x', notes: null }, 1, 0, at += 1000);
    const fields = { task: 'TODO_' + name, status: 'todo' };
    store.appendWorkStateEntry({ project: 'app', listName: 'list-' + name, fields, createdAtEpoch: at += 60_000 });
    store.db.prepare("INSERT INTO tool_uses (tool_use_id, content_session_id, session_db_id, project, tool_name, tool_input, created_at, created_at_epoch) VALUES (?, ?, ?, 'app', 'mcp__mem__work_state_write', ?, 'x', ?)")
      .run('tool-' + name, 'host-' + name, id, JSON.stringify({ list: 'list-' + name, fields }), at + 50);
  }
  session('normal', null, 2);
  session('lab', 'lab', 60);
  session('other', 'other', 60);
  session('newlab', 'lab', 0);

  const search = new SearchManager(new SessionSearch(store.db), store, null, new FormattingService(), new TimelineService());
  const reader = new ContextReadWorkerClient();
  const cache = new ContextCacheService({ renderVariant: keys => routes.renderContextVariant(keys), expandProjectReadKeys: projects => reader.readKeys(projects) });
  const routes = new SearchRoutes(search, cache, null, reader);
  const app = express(); app.use(express.json());
  routes.setupRoutes(app);
  new DataRoutes({}, { getSessionStore: () => store }, {}, {}, {}, Date.now()).setupRoutes(app);
  cache.start();
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const root = 'http://127.0.0.1:' + server.address().port;
  const text = path => fetch(root + path).then(response => response.text());
  const semantic = contentSessionId => fetch(root + '/api/context/semantic', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ q: 'importer retry budget', project: 'app', limit: 5, format: 'index', contentSessionId }) }).then(response => response.text());
  const inject = '/api/context/inject?projects=app&platformSource=claude';
  const cached = () => readContextCache(contextCacheKeys(['app'], 'claude', false))?.body ?? null;
  const file = '/api/observations/by-file?path=src/importer.ts&projects=app&limit=5';
  const out = {};
  try {
    out.labStart = await text(inject + '&observerRoute=lab');
    out.cachedAfterLab = cached();
    out.normalStart = await text(inject);
    out.cachedAfterNormal = cached();
    out.semanticNormal = await semantic('host-normal');
    out.semanticUnknown = await semantic(undefined);
    out.semanticLab = await semantic('host-newlab');
    out.fileNormal = await text(file + '&contentSessionId=host-normal');
    out.fileUnknown = await text(file);
    out.fileLab = await text(file + '&contentSessionId=host-newlab');
    out.briefingNormal = await loadSessionStartContext({ sessionDbId: 1, project: 'app', platformSource: 'claude', observerRoute: null }, directory);
    out.briefingLab = await loadSessionStartContext({ sessionDbId: 4, project: 'app', platformSource: 'claude', observerRoute: 'lab' }, directory);
    out.askedSearch = await text('/api/search?query=importer%20retry%20budget&project=app&limit=100');
    out.folderAsked = await text('/api/search/by-file?filePath=src&project=app&isFolder=true&limit=5');
    out.folderUnasked = await text('/api/search/by-file?filePath=src&project=app&isFolder=true&limit=5&unasked=true');
    const lookup = '/api/search?query=importer%20retry%20budget&project=app&limit=8&type=observations&format=json&unasked=true';
    out.lookupNormal = await text(lookup + '&contentSessionId=host-normal');
    out.lookupLab = await text(lookup + '&contentSessionId=host-newlab');
    out.workStateAsked = JSON.stringify(store.getWorkStateEntries(['app']));
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    cache.stop(); await reader.close(); store.close();
  }
  require('node:fs').writeFileSync(join(directory, 'out.json'), JSON.stringify(out));
  process.exit(0);
`;

let directory: string;
let out: Record<string, string>;

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'cm-routes-'));
  writeFileSync(join(directory, 'settings.json'), JSON.stringify({ CLAUDE_MEM_RUNTIME: 'worker', CLAUDE_MEM_WORKER_PORT: '1' }));
  const result = Bun.spawnSync([process.execPath, '-e', child], {
    cwd: process.cwd(),
    env: { ...process.env, CLAUDE_MEM_DATA_DIR: directory, CLAUDE_CONFIG_DIR: directory, CLAUDE_MEM_RUNTIME: 'worker', CLAUDE_MEM_EXCLUDED_PROJECTS: '',
      CLAUDE_MEM_MODES_DIR: join(process.cwd(), 'plugin/modes'), CLAUDE_MEM_TELEMETRY_ENABLED: 'false', CLAUDE_MEM_CHROMA_ENABLED: 'false',
      CLAUDE_MEM_WORK_STATE_ENABLED: 'true', CLAUDE_MEM_CONTEXT_SHOW_LAST_MESSAGE: 'false' },
  });
  if (result.exitCode !== 0) throw new Error(new TextDecoder().decode(result.stderr) + new TextDecoder().decode(result.stdout));
  out = JSON.parse(require('node:fs').readFileSync(join(directory, 'out.json'), 'utf8'));
}, 40_000);

afterAll(() => rmSync(directory, { recursive: true, force: true }));

/** Which sessions' content a body holds. */
const seen = (body: string | null) => ['normal', 'lab', 'other']
  .filter(name => new RegExp(`(NOTE|SUMMARY|TODO)_${name}(_|\\b)`).test(body ?? ''));

describe('observer routes: what a session is shown unasked', () => {
  it('session-start context of an unrouted session holds nothing of routed sessions, and still fills up with normal notes', () => {
    expect(seen(out.normalStart)).toEqual(['normal']);
    for (const wanted of ['NOTE_normal_0', 'NOTE_normal_1', 'TODO_normal']) expect(out.normalStart).toContain(wanted);
  });

  it('a routed session reads normal notes and those of its own route', () => {
    expect(seen(out.labStart)).toEqual(['normal', 'lab']);
    expect(out.labStart).toContain('NOTE_lab_59');
    expect(out.labStart).toContain('TODO_lab');
  });

  it('never leaves a routed session\'s context in the cache every session reads', () => {
    expect(seen(out.cachedAfterLab)).not.toContain('lab');
    expect(seen(out.cachedAfterNormal)).toEqual(['normal']);
  });

  it('semantic injection looks up the route of the session that asks', () => {
    expect(seen(out.semanticNormal)).toEqual(['normal']);
    expect(out.semanticNormal).toContain('NOTE_normal_0');
    expect(seen(out.semanticUnknown)).toEqual(['normal']);
    expect(seen(out.semanticLab)).toContain('lab');
    expect(seen(out.semanticLab)).not.toContain('other');
  });

  it('so does the index added beside a native memory lookup', () => {
    expect(seen(out.lookupNormal)).toEqual(['normal']);
    expect(seen(out.lookupLab)).toContain('lab');
    expect(seen(out.lookupLab)).not.toContain('other');
  });

  it('notes shown when a file is read follow the same rule', () => {
    expect(JSON.parse(out.fileNormal).observations.map((row: { title: string }) => row.title)).toEqual(['NOTE_normal_1', 'NOTE_normal_0']);
    expect(seen(out.fileUnknown)).toEqual(['normal']);
    expect(seen(out.fileLab)).toEqual(['lab']);
  });

  it('the normal observer is briefed without routed notes, a route\'s observer with its own', () => {
    expect(seen(out.briefingNormal)).toEqual(['normal']);
    expect(out.briefingNormal).toContain('NOTE_normal_1');
    expect(seen(out.briefingLab)).toEqual(['normal', 'lab']);
  });

  it('folder CLAUDE.md files, written unasked, hold normal notes only', () => {
    expect(seen(out.folderUnasked)).toEqual(['normal']);
    expect(seen(out.folderAsked)).toEqual(['other']);
  });

  it('a search somebody asks for finds everything and tags what a routed session wrote', () => {
    expect(seen(out.askedSearch)).toEqual(['normal', 'lab', 'other']);
    expect(out.askedSearch).toContain('[routed] NOTE_lab_59');
    expect(out.askedSearch).not.toContain('[routed] NOTE_normal');
    expect(seen(out.workStateAsked)).toEqual(['normal', 'lab', 'other']);
  });
});

describe('observer routes: semantic matches', () => {
  it('drops routed matches before the limit counts, and only for a read nobody asked for', async () => {
    const store = new SessionStore(':memory:');
    try {
      const note = (name: string, route: string | null) => {
        const id = store.createSDKSession(`host-${name}`, 'app', 'ask', undefined, 'claude');
        store.ensureMemorySessionIdRegistered(id, `memory-${name}`);
        if (route) store.setSessionObserverRoute(id, route);
        return store.storeObservation(`memory-${name}`, 'app', { type: 'discovery', title: name, subtitle: null, facts: [],
          narrative: 'importer', concepts: ['how-it-works'], files_read: [], files_modified: [] }, 1).id;
      };
      const ids = [note('lab-1', 'lab'), note('lab-2', 'lab'), note('normal', null), note('other', 'other')];
      const chroma = { queryChroma: async () => ({ ids, distances: ids.map(() => 0.1),
        metadatas: ids.map(id => ({ sqlite_id: id, doc_type: 'observation', created_at_epoch: Date.now() })) }) };
      const search = new SearchManager(new SessionSearch(store.db), store, chroma as any, new FormattingService(), new TimelineService());
      const titles = async (extra: Record<string, unknown>) =>
        (await search.search({ query: 'importer', type: 'observations', project: 'app', limit: '2', format: 'json', ...extra }))
          .observations.map((row: { title: string }) => row.title);
      expect(await titles({ visibleToRoute: null })).toEqual(['normal']);
      expect(await titles({ visibleToRoute: 'other' })).toEqual(['normal', 'other']);
      expect(await titles({})).toEqual(['lab-1', 'lab-2']);
    } finally { store.close(); }
  });
});
