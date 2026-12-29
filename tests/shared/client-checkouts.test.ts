import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { execFileSync } from 'child_process';
import express from 'express';
import type { Server } from 'http';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { CLIENT_CHECKOUT_HEADER, encodeClientCheckout, knownClientCheckout, rememberClientCheckout, requestCwd } from '../../src/shared/client-checkouts.js';
import { createMiddleware } from '../../src/services/worker/http/middleware.js';
import { getProjectContext } from '../../src/utils/project-name.js';

const repo = { primary: 'repo', parent: null, isWorktree: false, isSubmodule: false, allProjects: ['repo'], keySource: 'path' as const };
let dir: string;
let previous: string | undefined;
beforeEach(() => {
  previous = process.env.CLAUDE_MEM_DATA_DIR;
  dir = mkdtempSync(join(tmpdir(), 'client-checkouts-'));
  process.env.CLAUDE_MEM_DATA_DIR = dir;
});
afterEach(() => {
  if (previous === undefined) delete process.env.CLAUDE_MEM_DATA_DIR;
  else process.env.CLAUDE_MEM_DATA_DIR = previous;
  rmSync(dir, { recursive: true, force: true });
});

describe('projects of folders on a client machine', () => {
  it('names a folder this machine cannot see as its client did', () => {
    const cwd = '/only-on-the-client/repo/café/sub';
    expect(getProjectContext(cwd).primary).toBe('sub');
    rememberClientCheckout(encodeClientCheckout(cwd, repo)!);
    expect(getProjectContext(cwd)).toEqual(repo);
  });

  it('trusts its own disk over a client for a folder it can see', () => {
    rememberClientCheckout(encodeClientCheckout(dir, repo)!);
    expect(getProjectContext(dir).primary).toBe(basename(dir));
  });

  it('ignores a malformed header and follows a renamed project', () => {
    rememberClientCheckout('not json');
    rememberClientCheckout(Buffer.from('{"cwd":"/x","context":{}}').toString('base64url'));
    expect(existsSync(join(dir, 'state', 'client-checkouts.json'))).toBe(false);
    rememberClientCheckout(encodeClientCheckout('/x/y', repo)!);
    rememberClientCheckout(encodeClientCheckout('/x/y', { ...repo, primary: 'renamed' })!);
    expect(knownClientCheckout('/x/y')?.primary).toBe('renamed');
  });

  it('finds the folder in a query, a body and a spooled event', () => {
    expect(requestCwd('/api/work-state?cwd=%2Fa%20b&list=x', undefined)).toBe('/a b');
    expect(requestCwd('/api/x', JSON.stringify({ cwd: '/a' }))).toBe('/a');
    expect(requestCwd('/api/x', JSON.stringify({ entry: { payload: { cwd: '/b' } } }))).toBe('/b');
    expect(requestCwd('/api/health', undefined)).toBeNull();
  });

  it('travels from the client request to the worker, only for a remote worker', async () => {
    const seen: Array<string | undefined> = [];
    const app = express();
    app.use(...createMiddleware());
    app.post('/api/x', (req, res) => { seen.push(req.get(CLIENT_CHECKOUT_HEADER)); res.json({}); });
    const server = await new Promise<Server>(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const { port } = server.address() as { port: number };
    const sub = join(dir, 'checkout', 'sub');
    mkdirSync(sub, { recursive: true });
    execFileSync('git', ['init', '-q', join(dir, 'checkout')]);
    // A child process, because the client reads its worker settings once.
    const post = async (workerUrl: string) => {
      const child = Bun.spawn([process.execPath, '-e', `
        const { workerHttpRequest } = await import(${JSON.stringify(join(import.meta.dir, '../../src/shared/worker-utils.ts'))});
        await workerHttpRequest('/api/x', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cwd: ${JSON.stringify(sub)} }) });
      `], { env: { ...process.env, CLAUDE_MEM_DATA_DIR: join(dir, 'client'), CLAUDE_MEM_WORKER_HOST: '127.0.0.1', CLAUDE_MEM_WORKER_PORT: String(port), CLAUDE_MEM_WORKER_URL: workerUrl }, stdout: 'ignore', stderr: 'ignore' });
      expect(await child.exited).toBe(0);
    };
    try {
      await post('');
      await post(`http://127.0.0.1:${port}`);
    } finally {
      server.closeAllConnections();
      server.close();
    }
    expect(seen).toHaveLength(2);
    expect(seen[0]).toBeUndefined();
    rmSync(join(dir, 'checkout'), { recursive: true });
    expect(getProjectContext(sub).primary).toBe('checkout');
    expect(knownClientCheckout(sub)?.primary).toBe('checkout');
  });
});
