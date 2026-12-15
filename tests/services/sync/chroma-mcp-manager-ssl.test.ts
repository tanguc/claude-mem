import { describe, it, expect, beforeEach, afterAll, mock } from 'bun:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

// Capture real exports before mock.module mutates the live namespace, then
// re-register the snapshots in afterAll so these mocks do not leak into later
// test files (bun's mock.module is process-global; mock.restore() does NOT undo it).
import * as realSettingsDefaultsManager from '../../../src/shared/SettingsDefaultsManager.js';
import * as realPaths from '../../../src/shared/paths.js';
import * as realLogger from '../../../src/utils/logger.js';
import * as realSdkClientStdio from '@modelcontextprotocol/sdk/client/stdio.js';
import * as realSdkClientIndex from '@modelcontextprotocol/sdk/client/index.js';
const realSettingsSnapshot = { ...realSettingsDefaultsManager };
const realPathsSnapshot = { ...realPaths };
const realLoggerSnapshot = { ...realLogger };
const realSdkClientStdioSnapshot = { ...realSdkClientStdio };
const realSdkClientIndexSnapshot = { ...realSdkClientIndex };
const realChildProcess = require('node:child_process');

let currentSettings: Record<string, string> = {};

let capturedTransportOpts: { command: string; args: string[]; env?: Record<string, string> } | null = null;

class FakeChildProcess extends EventEmitter {
  pid = 200_000;
  stdout = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;

  finish(code: number | null): void {
    this.exitCode = code;
    this.stdout.end();
    this.stderr.end();
    this.emit('close', code, null);
  }

  kill(): boolean {
    this.finish(null);
    return true;
  }
}

mock.module('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: class FakeTransport {
    onclose: (() => void) | null = null;
    stderr = new PassThrough();
    constructor(opts: { command: string; args: string[]; env?: Record<string, string> }) {
      capturedTransportOpts = { command: opts.command, args: opts.args, env: opts.env };
    }
    async close() {}
  },
}));

mock.module('@modelcontextprotocol/sdk/client/index.js', () => ({
  Client: class FakeClient {
    constructor() {}
    async connect() {}
    async callTool() {
      return { content: [{ type: 'text', text: '{}' }] };
    }
    async close() {}
  },
}));

mock.module('../../../src/shared/SettingsDefaultsManager.js', () => ({
  SettingsDefaultsManager: {
    get: (key: string) => currentSettings[key] ?? '',
    getInt: () => 0,
    loadFromFile: () => currentSettings,
  },
}));

mock.module('../../../src/shared/paths.js', () => ({
  USER_SETTINGS_PATH: '/tmp/fake-settings.json',
  paths: {
    chroma: () => '/tmp/fake-chroma',
    combinedCerts: () => '/tmp/fake-combined-certs.pem',
  },
}));

mock.module('../../../src/utils/logger.js', () => ({
  logger: {
    info: () => {},
    debug: () => {},
    warn: () => {},
    error: () => {},
    failure: () => {},
  },
}));

mock.module('child_process', () => {
  const original = require('node:child_process');
  return {
    ...original,
    spawn: () => {
      const child = new FakeChildProcess();
      queueMicrotask(() => child.finish(0));
      return child;
    },
    execSync: () => '',
  };
});

import { ChromaMcpManager } from '../../../src/services/sync/ChromaMcpManager.js';

afterAll(() => {
  if (savedUvExcludeNewer === undefined) delete process.env.UV_EXCLUDE_NEWER;
  else process.env.UV_EXCLUDE_NEWER = savedUvExcludeNewer;
  ChromaMcpManager.setUvxAvailabilityProbeForTesting(null);
  ChromaMcpManager.setNiceAvailabilityProbeForTesting(null);
  ChromaMcpManager.setTasksetAvailabilityProbeForTesting(null);
  ChromaMcpManager.setAllowedCpusProbeForTesting(null);
  mock.module('../../../src/shared/SettingsDefaultsManager.js', () => realSettingsSnapshot);
  mock.module('../../../src/shared/paths.js', () => realPathsSnapshot);
  mock.module('../../../src/utils/logger.js', () => realLoggerSnapshot);
  mock.module('child_process', () => realChildProcess);
  // The MCP SDK mocks must be re-registered too: leaking FakeClient (no
  // listTools, canned callTool) breaks tests/server/mcp/recall-mcp-server.test.ts
  // whenever the readdir-dependent file order runs it after this file.
  mock.module('@modelcontextprotocol/sdk/client/stdio.js', () => realSdkClientStdioSnapshot);
  mock.module('@modelcontextprotocol/sdk/client/index.js', () => realSdkClientIndexSnapshot);
});

function expectLauncherPrefixBeforeMode(args: string[], mode: 'http' | 'persistent') {
  const fromIdx = args.indexOf('--from');
  expect(fromIdx).toBeGreaterThan(-1);
  expect(args[fromIdx + 1]).toBe('chroma-mcp==0.2.6');
  expect(args[fromIdx + 2]).toBe('chroma-mcp');
  expect(args[fromIdx + 3]).toBe('--client-type');
  expect(args[fromIdx + 4]).toBe(mode);
  expect(args.filter(arg => arg === 'chromadb==1.5.9')).toHaveLength(1);
  expect(args.slice(0, fromIdx)).toEqual([
    '--python', '3.13',
    '--with', 'onnxruntime>=1.20',
    '--with', 'protobuf<7',
    '--with', 'chromadb==1.5.9',
    '--with', 'pydantic<2.14',
    '--exclude-newer', '2026-11-25T00:00:00Z',
  ]);
}

async function assertSslFlag(sslSetting: string | undefined, expectedValue: string) {
  currentSettings = { CLAUDE_MEM_CHROMA_MODE: 'remote' };
  if (sslSetting !== undefined) currentSettings.CLAUDE_MEM_CHROMA_SSL = sslSetting;

  await mgr.callTool('chroma_list_collections', {});

  expect(capturedTransportOpts).not.toBeNull();
  expectLauncherPrefixBeforeMode(capturedTransportOpts!.args, 'http');
  const sslIdx = capturedTransportOpts!.args.indexOf('--ssl');
  expect(sslIdx).not.toBe(-1);
  expect(capturedTransportOpts!.args[sslIdx + 1]).toBe(expectedValue);
}

let mgr: ChromaMcpManager;
const savedUvExcludeNewer = process.env.UV_EXCLUDE_NEWER;

describe('ChromaMcpManager SSL flag regression (#1286)', () => {
  beforeEach(async () => {
    await ChromaMcpManager.reset();
    capturedTransportOpts = null;
    currentSettings = {};
    // An exported UV_EXCLUDE_NEWER makes the launcher omit --exclude-newer.
    delete process.env.UV_EXCLUDE_NEWER;
    ChromaMcpManager.setUvxAvailabilityProbeForTesting(() => true);
    // These tests assert the bare uvx launch args; nice/taskset wrapping have their own tests.
    ChromaMcpManager.setNiceAvailabilityProbeForTesting(() => false);
    ChromaMcpManager.setTasksetAvailabilityProbeForTesting(() => false);
    mgr = ChromaMcpManager.getInstance();
  });

  it('emits --ssl false when CLAUDE_MEM_CHROMA_SSL=false', async () => {
    await assertSslFlag('false', 'false');
  });

  it('emits --ssl true when CLAUDE_MEM_CHROMA_SSL=true', async () => {
    await assertSslFlag('true', 'true');
  });

  it('defaults --ssl false when CLAUDE_MEM_CHROMA_SSL is not set', async () => {
    await assertSslFlag(undefined, 'false');
  });

  it('omits --ssl entirely in local mode', async () => {
    currentSettings = {
      CLAUDE_MEM_CHROMA_MODE: 'local',
    };

    await mgr.callTool('chroma_list_collections', {});

    expect(capturedTransportOpts).not.toBeNull();
    const args = capturedTransportOpts!.args;
    expect(args).not.toContain('--ssl');
    expectLauncherPrefixBeforeMode(args, 'persistent');
    expect(args).toContain('--client-type');
    expect(args[args.indexOf('--client-type') + 1]).toBe('persistent');
  });

  it('sends the remote API key as X-Chroma-Token env auth, never as --api-key', async () => {
    currentSettings = {
      CLAUDE_MEM_CHROMA_MODE: 'remote',
      CLAUDE_MEM_CHROMA_SSL: 'true',
      CLAUDE_MEM_CHROMA_API_KEY: 'test-token',
    };

    await mgr.callTool('chroma_list_collections', {});

    expect(capturedTransportOpts).not.toBeNull();
    expect(capturedTransportOpts!.args).not.toContain('--api-key');
    expect(capturedTransportOpts!.args).not.toContain('test-token');
    expect(capturedTransportOpts!.env).toMatchObject({
      CHROMA_CLIENT_AUTH_PROVIDER: 'chromadb.auth.token_authn.TokenAuthClientProvider',
      CHROMA_CLIENT_AUTH_CREDENTIALS: 'test-token',
      CHROMA_AUTH_TOKEN_TRANSPORT_HEADER: 'X-Chroma-Token',
    });
  });

  it('adds no Chroma auth env in local mode or without a key', () => {
    expect(ChromaMcpManager.getRemoteAuthEnv({ CLAUDE_MEM_CHROMA_MODE: 'local', CLAUDE_MEM_CHROMA_API_KEY: 'k' })).toEqual({});
    expect(ChromaMcpManager.getRemoteAuthEnv({ CLAUDE_MEM_CHROMA_MODE: 'remote', CLAUDE_MEM_CHROMA_API_KEY: ' ' })).toEqual({});
    expect(ChromaMcpManager.getRemoteAuthEnv({ CLAUDE_MEM_CHROMA_MODE: 'remote' })).toEqual({});
  });

  it('launches the vendored patched chroma-mcp wheel when it sits next to the bundle', () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const path = require('node:path');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cm-vendor-'));
    try {
      const scriptDir = path.join(root, 'scripts');
      fs.mkdirSync(scriptDir);
      expect(ChromaMcpManager.resolveChromaMcpSource(scriptDir)).toBe('chroma-mcp==0.2.6');
      fs.mkdirSync(path.join(root, 'vendor'));
      const wheel = path.join(root, 'vendor', 'chroma_mcp-0.2.6+claudemem1-py3-none-any.whl');
      fs.writeFileSync(wheel, '');
      expect(ChromaMcpManager.resolveChromaMcpSource(scriptDir)).toBe(path.join(scriptDir, '..', 'vendor', 'chroma_mcp-0.2.6+claudemem1-py3-none-any.whl'));
      expect(ChromaMcpManager.resolveChromaMcpSource('')).toBe('chroma-mcp==0.2.6');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

});
