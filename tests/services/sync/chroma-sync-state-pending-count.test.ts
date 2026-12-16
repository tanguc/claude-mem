import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ChromaSyncState } from '../../../src/services/sync/ChromaSyncState.js';

// GET /api/metrics chroma.pendingRows

describe('ChromaSyncState.countPendingRows', () => {
  let dataDir: string;
  let previousDataDir: string | undefined;

  beforeEach(() => {
    previousDataDir = process.env.CLAUDE_MEM_DATA_DIR;
    dataDir = mkdtempSync(join(tmpdir(), 'claude-mem-pending-count-'));
    process.env.CLAUDE_MEM_DATA_DIR = dataDir;
    ChromaSyncState.resetCacheForTests();
  });

  afterEach(() => {
    ChromaSyncState.resetCacheForTests();
    if (previousDataDir === undefined) {
      delete process.env.CLAUDE_MEM_DATA_DIR;
    } else {
      process.env.CLAUDE_MEM_DATA_DIR = previousDataDir;
    }
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('is 0 without a state file', () => {
    expect(ChromaSyncState.countPendingRows()).toBe(0);
  });

  it('sums pending ids over projects and kinds, plus pending row deletes', () => {
    ChromaSyncState.markPending('a', 'observations', [1, 2, 3]);
    ChromaSyncState.markPending('a', 'prompts', [4]);
    ChromaSyncState.markPending('b', 'summaries', [5, 6]);
    ChromaSyncState.markPendingRowDeletes([{ docType: 'observation', sqliteId: 9 }]);
    expect(ChromaSyncState.countPendingRows()).toBe(7);

    ChromaSyncState.clearPending('a', 'observations', [1, 2, 3]);
    expect(ChromaSyncState.countPendingRows()).toBe(4);
  });
});
