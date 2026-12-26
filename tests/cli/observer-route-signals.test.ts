import { afterEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { observerRouteSignals } from '../../src/cli/observer-route-signals.js';
import { SettingsDefaultsManager } from '../../src/shared/SettingsDefaultsManager.js';

const ROUTES = [{ name: 'lab', session_models: ['lab/*'], endpoints: [{ name: 'local', base_url: 'http://127.0.0.1:1/v1', model: 'm' }] }];
const on = { ...SettingsDefaultsManager.getAllDefaults(), CLAUDE_MEM_OBSERVER_ROUTES: JSON.stringify(ROUTES) };
const off = SettingsDefaultsManager.getAllDefaults();

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function session(mainModel?: string, subagentModel?: string) {
  const dir = mkdtempSync(join(tmpdir(), 'cmem-signals-'));
  dirs.push(dir);
  const transcriptPath = join(dir, 'abc.jsonl');
  const line = (model: string) => JSON.stringify({ type: 'api-request', params: { model } }) + '\n';
  writeFileSync(transcriptPath, mainModel ? line(mainModel) : '');
  if (subagentModel) {
    mkdirSync(join(dir, 'abc', 'subagents'), { recursive: true });
    writeFileSync(join(dir, 'abc', 'subagents', 'agent-a1.jsonl'), line(subagentModel));
  }
  return { sessionId: 'abc', cwd: dir, transcriptPath };
}

describe('observerRouteSignals', () => {
  it('reports nothing while routes are off and no route is named', () => {
    expect(observerRouteSignals(session('lab/one'), { settings: off, env: { ANTHROPIC_MODEL: 'lab/one' } })).toEqual({});
  });

  it('reports the session model once routes are configured', () => {
    expect(observerRouteSignals(session('lab/one'), { settings: on, env: {} })).toEqual({ sessionModels: ['lab/one'] });
  });

  it('adds the model of the subagent that ran the tool', () => {
    expect(observerRouteSignals({ ...session('claude-sonnet-5', 'lab/one'), agentId: 'a1' }, { settings: on, env: {} }))
      .toEqual({ sessionModels: ['lab/one', 'claude-sonnet-5'] });
  });

  it('uses the configured model only until the transcript names one', () => {
    const env = { ANTHROPIC_MODEL: 'opus[1m]', ANTHROPIC_DEFAULT_OPUS_MODEL: 'lab/one' };
    expect(observerRouteSignals(session(), { settings: on, env })).toEqual({ sessionModels: ['lab/one', 'opus[1m]'] });
    expect(observerRouteSignals(session('claude-sonnet-5'), { settings: on, env })).toEqual({ sessionModels: ['claude-sonnet-5'] });
  });

  it('carries the route named in the environment, with the setting empty too', () => {
    const env = { CLAUDE_MEM_OBSERVER_ROUTE: ' lab ' };
    expect(observerRouteSignals(session('claude-sonnet-5'), { settings: off, env })).toEqual({ observerRoute: 'lab' });
    expect(observerRouteSignals(session('claude-sonnet-5'), { settings: on, env }))
      .toEqual({ sessionModels: ['claude-sonnet-5'], observerRoute: 'lab' });
  });

  it('does not lend this process environment to a replayed transcript event', () => {
    const env = { CLAUDE_MEM_OBSERVER_ROUTE: 'lab', ANTHROPIC_MODEL: 'lab/one' };
    expect(observerRouteSignals({ ...session(), eventOccurredAtEpochMs: 1 }, { settings: on, env })).toEqual({});
  });
});
