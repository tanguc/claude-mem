import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Worker } from 'node:worker_threads';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { RefreshReader } from '../../src/services/work-view/RefreshReader.js';
import { AutoRefreshWorker } from '../../src/services/work-view/auto-refresh-worker.mjs';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function ledger() {
  const dir = mkdtempSync(join(tmpdir(), 'refresh-reader-'));
  dirs.push(dir);
  const databasePath = join(dir, 'claude-mem.db');
  const store = new SessionStore(databasePath);
  const id = store.createSDKSession('reader-session', 'repo', 'add the export button', 'title', 'claude');
  store.saveUserPrompt('reader-session', 1, 'add the export button', id);
  store.close();
  return { databasePath, ledgerDir: dir };
}
const context = { now: Date.now(), localDeviceId: '' };

describe('My Work refresh reads', () => {
  it('answers from its own thread, and keeps the error class of a refused command', async () => {
    const reader = new RefreshReader(ledger(), { idleMs: 1 });
    const [needs, pending, unknown] = await Promise.allSettled([
      reader.read(['refresh-needs'], context), reader.read(['pending', '--days', '14'], context), reader.read(['show', 'g_000000000000'], context),
    ]);
    expect(needs).toMatchObject({ status: 'fulfilled', value: { ungrouped: 1, needed: true } });
    expect(pending).toMatchObject({ status: 'fulfilled', value: { due: 0, groups: [] } });
    expect((unknown as PromiseRejectedResult).reason).toBeInstanceOf(TypeError);
    // after the idle time the thread is gone; the next read opens another
    await Bun.sleep(30);
    expect(await reader.read(['refresh-needs'], context)).toMatchObject({ ungrouped: 1 });
  });

  it('fails a read that never answers and replaces the thread', async () => {
    let opened = 0, terminated = 0;
    const silent = () => { opened++; return { on() {}, ref() {}, unref() {}, postMessage() {}, terminate: async () => { terminated++; return 0; } } as unknown as Worker; };
    const reader = new RefreshReader(ledger(), { timeoutMs: 5, createWorker: silent });
    await expect(reader.read(['refresh-needs'], context)).rejects.toThrow('got no answer');
    await expect(reader.read(['refresh-needs'], context)).rejects.toThrow('got no answer');
    expect([opened, terminated]).toEqual([2, 2]);
  });

  it('starts one run when Refresh now is pressed while a check still reads', async () => {
    const { ledgerDir } = ledger();
    let answer!: (needs: object) => void;
    let reads = 0, runs = 0;
    const worker = new AutoRefreshWorker({
      dir: ledgerDir, localDeviceId: () => '', openDatabase: () => { throw new Error('read in place'); },
      readNeeds: () => new Promise<never>(resolve => { reads++; if (reads === 1) answer = resolve as never; else resolve({ needed: false } as never); }),
      runJob: async () => { runs++; return { state: 'ok', agent: 'claude-code', result: null, error: null }; },
    });
    const check = worker.check();
    const manual = worker.runNow({ reason: 'manual' });
    expect(await worker.check()).toBe('running');
    answer({ needed: true });
    expect(await check).toBe('ok');
    expect(['idle', 'running']).toContain(await manual);
    expect(runs).toBe(1);
  });
});
