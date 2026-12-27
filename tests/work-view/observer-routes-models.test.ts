import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { writeOwnerPromptsFile } from '../../src/services/prompt-import/owner-prompts-file.js';
import type { OwnerPrompt } from '../../src/services/prompt-import/index.js';
import { routedContentSessionIds } from '../../src/shared/observer-route-visibility.js';
import { buildAgentView, readAgentRecords } from '../../src/services/work-view/agent-view.mjs';
import { reduceWorkState, readWorkStateRows } from '../../src/services/work-view/work-state-reduce.mjs';
import { HumanCopyWorker } from '../../src/services/work-view/human-copy-worker.mjs';
import { groupIdFor, groupingInput, readCandidates, readLedger, runCli } from '../../src/services/work-view/request-groups.mjs';
import { contextReader } from '../../src/services/work-view/request-judge.mjs';
import { labelOpenWorkState } from '../../src/services/work-view/work-state-labels.mjs';
import { buildRefreshTask } from '../../src/services/work-view/refresh-task.js';
import { scratchDir } from '../helpers/scratch-dir.js';

/**
 * My Work's own model calls (grouping, reviews, goals, labels, card text) and
 * sessions on an observer route. SECRET is what no input may hold.
 */
const NOW = Date.now(), HOUR = 3_600_000;
const key = (session: string) => JSON.stringify(['conversation', 'claude', session]);
let store: SessionStore;
let dir: string;

function addSession(name: string, route: string | null, words: string): void {
  const id = store.createSDKSession(name, 'app', `Build the ${words} importer page`, undefined, 'claude');
  store.ensureMemorySessionIdRegistered(id, `memory-${name}`);
  store.saveUserPrompt(name, 1, `Build the ${words} importer page`, id);
  if (route) store.setSessionObserverRoute(id, route);
  store.storeObservation(`memory-${name}`, 'app', { type: 'discovery', title: `Note about ${words}`, subtitle: null, facts: [],
    narrative: words, concepts: ['how-it-works'], files_read: [], files_modified: [] }, 1, 0, NOW - HOUR);
}

function writeState(session: string, list: string, words: string, at: number): void {
  const fields = { task: `Step ${words}`, status: 'doing', left: words };
  store.appendWorkStateEntry({ project: 'app', listName: list, fields, createdAtEpoch: at });
  const id = (store.db.prepare('SELECT id FROM sdk_sessions WHERE content_session_id = ?').get(session) as { id: number }).id;
  store.db.prepare(`INSERT INTO tool_uses (tool_use_id, content_session_id, session_db_id, project, tool_name, tool_input, created_at, created_at_epoch)
    VALUES (?, ?, ?, 'app', 'mcp__mem__work_state_write', ?, 'x', ?)`).run(`${session}-${at}`, session, id, JSON.stringify({ list, fields }), at + 40);
}

beforeEach(() => {
  dir = scratchDir('observer-routes-my-work');
  store = new SessionStore(':memory:');
  addSession('open', null, 'public');
  addSession('hidden', 'lab', 'SECRET');
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

describe('My Work leaves routed sessions out of its model calls', () => {
  it('grouping input, candidates and the judge\'s own reads', () => {
    expect(readCandidates(store.db, { sinceEpoch: NOW - 24 * HOUR }).map((candidate: any) => candidate.conversationKey)).toEqual([key('open')]);
    expect(readCandidates(store.db, { conversationKeys: [key('open'), key('hidden')] }).map((candidate: any) => candidate.conversationKey)).toEqual([key('open')]);
    expect(JSON.stringify(groupingInput(readLedger(dir), store.db, { sinceEpoch: NOW - 24 * HOUR }))).toMatch(/public(?!.*SECRET)/);
    const context = contextReader(store.db);
    expect(context(key('hidden'))).toMatchObject({ asks: [], agent_recorded: [] });
    expect(context(key('open')).agent_recorded).toEqual(['Note about public']);
  });

  it('a review of a group that already holds one', () => {
    store.db.run('UPDATE sdk_sessions SET observer_route = NULL');
    const decisions = join(dir, 'decisions.json');
    writeFileSync(decisions, JSON.stringify({ groups: [{ title: 'Importer page', conversations: [key('open'), key('hidden')],
      links: [{ kind: 'agent-judgment', conversations: [key('open'), key('hidden')], evidence: 'both ask for the importer page' }] }] }));
    runCli(['apply', decisions], { dir, database: store.db, now: NOW, print: () => {} });
    store.db.run("UPDATE sdk_sessions SET observer_route = 'lab' WHERE content_session_id = 'hidden'");
    let shown = '';
    runCli(['show', groupIdFor(key('open'))], { dir, database: store.db, now: NOW, print: (value: unknown) => { shown = JSON.stringify(value); } });
    expect(shown).toContain('Note about public');
    expect(shown).not.toContain('SECRET');
  });

  it('work-state labels', async () => {
    writeState('open', 'release', 'public', NOW - 3 * HOUR);
    writeState('hidden', 'release', 'SECRET', NOW - 2 * HOUR);
    writeState('hidden', 'lab-list', 'SECRET', NOW - HOUR);
    const sent: string[] = [];
    const client = { name: 'jev', url: 'http://127.0.0.1:1', model: 'fake', async decide(state: unknown, questions: Record<string, unknown>) {
      sent.push(JSON.stringify(state));
      return { model: 'fake', answers: Object.fromEntries(Object.keys(questions).map(id => {
        const choice = id === 'state' ? 'working' : 'none';
        return [id, { type: 'choice', choice, probabilities: { [choice]: 0.9 } }];
      })) };
    } };
    await labelOpenWorkState({ dir, database: store.db, client: client as any, wait: async () => {} });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('public');
    expect(sent.join('')).not.toContain('SECRET');
  });

  it('goals, which are read from the agents\' transcripts', async () => {
    const prompt = (sessionId: string, text: string): OwnerPrompt => ({ agent: 'claude-code', sessionId, nativePromptId: sessionId, at: NOW,
      cwd: '/work/app', project: 'app', platformSource: 'claude', text });
    const excludedSessionIds = routedContentSessionIds(store.db);
    expect([...excludedSessionIds]).toEqual(['hidden']);
    const result = await writeOwnerPromptsFile({ folder: dir, now: NOW, excludedSessionIds, sinceMinute: '2020-01-01 00:00',
      scan: async () => ({ agents: [], ownerPrompts: [prompt('open', 'public ask'), prompt('hidden', 'SECRET ask')], agentWritten: [prompt('hidden', 'SECRET paste')],
        ownerMemoryPromptIds: new Set<number>(), skippedSources: [] }) });
    expect(result).toMatchObject({ ownerPrompts: 1, excludedAgentWritten: 0, newPrompts: 1 });
    for (const file of ['owner-prompts.md', 'new-owner-prompts.md', 'excluded-agent-written-prompts.md']) {
      expect(readFileSync(join(dir, file), 'utf8')).not.toContain('SECRET');
    }
  });

  it('the refresh agent\'s memory search, which would find them', () => {
    const task = () => buildRefreshTask({ localDeviceId: () => '', needs: { due: 1, ungrouped: 0, goalsStale: false, unplaced: 0, needed: true } as any, reason: 'scheduled',
      dataDir: dir, ledgerDir: dir, pluginRoot: '/plugin', openDatabase: () => ({ prepare: (sql: string) => store.db.prepare(sql), close() {} }) as any });
    expect(task().claudeCode).toMatchObject({ plugins: [], allowedTools: [] });
    store.db.run('UPDATE sdk_sessions SET observer_route = NULL');
    expect(task().claudeCode.plugins).toHaveLength(1);
  });

  it('card text, while the page still lists the session', async () => {
    writeState('hidden', 'lab-list', 'SECRET', NOW - HOUR);
    const state = reduceWorkState(readWorkStateRows(store.db), { currentProject: 'app' });
    const view = buildAgentView(state, readAgentRecords(store.db, { workState: state }), {});
    const inputs: unknown[] = [];
    const worker = new HumanCopyWorker({ provider: async (input: unknown) => { inputs.push(input); return { error: 'fake' }; }, quietMs: 0, minIntervalMs: 0, warn: () => {} } as any);
    try {
      const { humanRequests } = worker.observe(view);
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(JSON.stringify(inputs)).toContain('public');
      expect(JSON.stringify(inputs)).not.toContain('SECRET');
      expect(humanRequests.find((request: any) => request.conversationKeys.includes(key('hidden')))).toMatchObject({ humanCopy: { state: 'unavailable' } });
    } finally { worker.close(); }
  });
});
