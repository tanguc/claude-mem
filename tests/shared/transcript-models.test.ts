import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { collectTranscriptModels } from '../../src/shared/transcript-models.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function transcript(...entries: unknown[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'cmem-models-'));
  dirs.push(dir);
  const path = join(dir, 'session.jsonl');
  writeFileSync(path, entries.map(entry => (typeof entry === 'string' ? entry : JSON.stringify(entry))).join('\n') + '\n');
  return path;
}
const request = (model: string) => ({ type: 'api-request', querySource: 'repl_main_thread', params: { model } });
const answer = (model: string, content: unknown = []) => ({ type: 'assistant', message: { role: 'assistant', model, content } });
const echo = (text: string) => ({ type: 'user', message: { role: 'user', content: `<local-command-stdout>${text}</local-command-stdout>` } });

describe('collectTranscriptModels', () => {
  it('returns the requested id and the one the endpoint answered with', () => {
    expect(collectTranscriptModels(transcript(request('lab/one[1m]'), answer('one')))).toEqual(['one', 'lab/one[1m]']);
  });

  it('reads a /model switch that has not been used yet', () => {
    const path = transcript(request('claude-sonnet-5'), answer('claude-sonnet-5'),
      echo('Set model to `lab/one[1m]` and saved as your default for new sessions'));
    expect(collectTranscriptModels(path)).toEqual(['lab/one[1m]', 'claude-sonnet-5']);
    expect(collectTranscriptModels(transcript({ type: 'system', subtype: 'local_command', content: '<local-command-stdout>Set model to lab/two</local-command-stdout>' })))
      .toEqual(['lab/two']);
  });

  it('ignores synthetic replies, torn lines and a model named inside a tool result', () => {
    const quoted = { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: '<local-command-stdout>Set model to `lab/one`' }] } };
    expect(collectTranscriptModels(transcript(answer('<synthetic>'), quoted, '{"type":"assistant","message":{"model":"lab'))).toEqual([]);
  });

  it('looks past a large newest entry for the requested id', () => {
    const path = transcript(request('lab/one'), answer('one', [{ type: 'text', text: 'x'.repeat(600 * 1024) }]));
    expect(collectTranscriptModels(path)).toEqual(['one', 'lab/one']);
  });

  it('returns nothing for a missing file', () => {
    expect(collectTranscriptModels('/tmp/no-such-transcript.jsonl')).toEqual([]);
  });
});
