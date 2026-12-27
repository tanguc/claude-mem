/** A bun:sqlite database, or My Work's narrower view of one. */
type ReadableDatabase = { prepare(sql: string): { all(...params: any[]): unknown[] } };

/**
 * Who may be shown a routed session's memory without asking for it
 * (CLAUDE_MEM_OBSERVER_ROUTES): that route's own sessions and nobody else.
 * `sessionAlias` is an sdk_sessions row; bind the reader's route, or null for a
 * session without one. A note whose session row is missing counts as normal.
 */
export function visibleToRouteSql(sessionAlias: string, route: '?' | 'NULL' = '?'): string {
  // IS, not =: a null route must answer false here, never NULL
  return `(${sessionAlias}.observer_route IS NULL OR ${sessionAlias}.observer_route IS ${route})`;
}

/** The same rule for a row that names its session through memory_session_id and has no join on it. */
export function rowVisibleToRouteSql(rowAlias: string, route: '?' | 'NULL' = '?'): string {
  return `COALESCE((SELECT ${visibleToRouteSql('rs', route)} FROM sdk_sessions rs WHERE rs.memory_session_id = ${rowAlias}.memory_session_id), 1)`;
}

/**
 * The same rule for work-state entries, which record no session. The captured
 * tool call names it: same list, within 5 seconds of the write, the window My
 * Work links the two by.
 */
export function workStateVisibleToRouteSql(entryAlias: string, route: '?' | 'NULL' = '?'): string {
  return `NOT EXISTS (
    SELECT 1 FROM tool_uses rt JOIN sdk_sessions rs ON rs.id = rt.session_db_id
    WHERE rt.created_at_epoch BETWEEN ${entryAlias}.created_at_epoch - 5000 AND ${entryAlias}.created_at_epoch + 5000
      AND NOT ${visibleToRouteSql('rs', route)}
      AND rt.tool_name LIKE '%work_state_write%'
      AND CASE WHEN json_valid(rt.tool_input) THEN json_extract(rt.tool_input, '$.list') END = ${entryAlias}.list_name)`;
}

/** False on a database its worker has not upgraded yet, where every session counts as normal. */
export function storesObserverRoutes(database: ReadableDatabase): boolean {
  const columns = database.prepare('PRAGMA table_info(sdk_sessions)').all() as Array<{ name: string }>;
  return columns.some(column => column.name === 'observer_route');
}

/** My Work's filter: sessions whose content may be sent to its models. Nothing to bind. */
export function unroutedSessionSql(database: ReadableDatabase, sessionAlias: string): string {
  return storesObserverRoutes(database) ? visibleToRouteSql(sessionAlias, 'NULL') : '1';
}

/** Host session ids My Work leaves out when it reads the agents' own transcripts. */
export function routedContentSessionIds(database: ReadableDatabase): Set<string> {
  const rows = database.prepare(`SELECT content_session_id FROM sdk_sessions WHERE NOT ${unroutedSessionSql(database, 'sdk_sessions')}`)
    .all() as Array<{ content_session_id: string }>;
  return new Set(rows.map(row => row.content_session_id));
}
