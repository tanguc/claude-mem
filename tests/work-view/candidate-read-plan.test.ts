import { describe, expect, it } from 'bun:test';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import { readCandidates } from '../../src/services/work-view/request-groups.mjs';

describe('My Work candidate read', () => {
  it('finds each session\'s activity without loading tool output or observations', () => {
    const store = new SessionStore(':memory:');
    try {
      const id = store.createSDKSession('plan-session', 'repo', 'add the export button', 'title', 'claude');
      store.saveUserPrompt('plan-session', 1, 'add the export button', id);
      const statements: string[] = [];
      const database = { prepare: (sql: string) => { statements.push(sql); return store.db.prepare(sql); } };
      expect(readCandidates(database as never, { sinceEpoch: 1 })).toHaveLength(1);

      const steps = statements.filter(sql => !sql.startsWith('PRAGMA')).flatMap(sql =>
        (store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>).map(({ detail }) => ({ sql, detail }))).filter(({ detail }) => /^(SCAN|SEARCH) (tool_uses|observations|o)\b/.test(detail));
      expect(steps.length).toBeGreaterThan(3);
      // the only rows read in full: the work-state writes (picked by id) and a session's own last tool calls
      for (const { sql, detail } of steps.filter(({ sql }) => !sql.includes('substr(tool_input'))) {
        if (detail.includes('INTEGER PRIMARY KEY')) expect(sql).toContain('work_state_write');
        else expect(detail).toContain('COVERING INDEX');
      }
    } finally { store.close(); }
  });
});
