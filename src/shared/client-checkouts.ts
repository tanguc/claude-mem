import { mkdirSync, readFileSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { z } from 'zod';
import { resolveDataDir } from './paths.js';
import { writeJsonFileAtomic } from './atomic-json.js';
import type { ProjectContext } from '../utils/project-name.js';

/**
 * Project identities of folders that exist only on a client's machine. A
 * worker names a project from its folder (git root, worktree, marker file). A
 * remote worker cannot see that folder and would fall back to its last path
 * segment, so `repo/subfolder` would become a project of its own. The client
 * sends what it resolved with each request that names a folder, and the worker
 * keeps it here.
 */
export const CLIENT_CHECKOUT_HEADER = 'x-claude-mem-checkout';

/** Node refuses requests whose headers pass 16 KB in total. */
const MAX_HEADER_LENGTH = 8 * 1024;
const MAX_CHECKOUTS = 5000;

const name = z.string().min(1).max(1024);
const contextSchema = z.object({
  primary: name,
  parent: name.nullable(),
  isWorktree: z.boolean(),
  isSubmodule: z.boolean(),
  allProjects: z.array(name).min(1).max(64),
  keySource: z.enum(['path', 'git-remote', 'environment']),
});
const checkoutSchema = z.object({ cwd: z.string().min(1).max(4096), context: contextSchema });

/** The folder a worker request names, from its query or JSON body. */
export function requestCwd(apiPath: string, body: string | undefined): string | null {
  const query = apiPath.indexOf('?');
  const fromQuery = query >= 0 ? new URLSearchParams(apiPath.slice(query + 1)).get('cwd') : null;
  if (fromQuery) return fromQuery;
  if (!body?.includes('"cwd"')) return null;
  try {
    const parsed = JSON.parse(body);
    const cwd = parsed?.cwd ?? parsed?.entry?.payload?.cwd;
    return typeof cwd === 'string' && cwd.trim() ? cwd : null;
  } catch {
    return null;
  }
}

/** Base64, because a folder or project name can hold characters a header cannot. */
export function encodeClientCheckout(cwd: string, context: ProjectContext): string | null {
  const encoded = Buffer.from(JSON.stringify({ cwd, context })).toString('base64url');
  return encoded.length <= MAX_HEADER_LENGTH ? encoded : null;
}

function checkoutsPath(): string {
  return join(resolveDataDir(), 'state', 'client-checkouts.json');
}

let cache: { path: string; mtimeMs: number; checkouts: Map<string, ProjectContext> } | null = null;

/** Read through a cache keyed on the file's time: the worker's reader threads see what its main thread writes. */
function loadCheckouts(): Map<string, ProjectContext> {
  const path = checkoutsPath();
  let mtimeMs: number;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    return new Map();
  }
  if (cache?.path === path && cache.mtimeMs === mtimeMs) return cache.checkouts;
  const checkouts = new Map<string, ProjectContext>();
  try {
    for (const [cwd, context] of Object.entries(JSON.parse(readFileSync(path, 'utf-8')))) {
      const parsed = contextSchema.safeParse(context);
      if (parsed.success) checkouts.set(cwd, parsed.data);
    }
  } catch {
    // An unreadable file is rebuilt from the next requests.
  }
  cache = { path, mtimeMs, checkouts };
  return checkouts;
}

export function knownClientCheckout(cwd: string): ProjectContext | null {
  return loadCheckouts().get(cwd) ?? null;
}

/** Remembers the identity a client's header carries. Ignores a malformed header; writes only on a change. */
export function rememberClientCheckout(header: string): void {
  let raw: unknown;
  try {
    raw = JSON.parse(Buffer.from(header, 'base64url').toString('utf-8'));
  } catch {
    return;
  }
  const parsed = checkoutSchema.safeParse(raw);
  if (!parsed.success) return;
  const { cwd, context } = parsed.data;
  const checkouts = new Map(loadCheckouts());
  if (JSON.stringify(checkouts.get(cwd)) === JSON.stringify(context)) return;
  checkouts.delete(cwd);
  checkouts.set(cwd, context);
  for (const oldest of checkouts.keys()) {
    if (checkouts.size <= MAX_CHECKOUTS) break;
    checkouts.delete(oldest);
  }
  const path = checkoutsPath();
  mkdirSync(dirname(path), { recursive: true });
  writeJsonFileAtomic(path, Object.fromEntries(checkouts), { mode: 0o600 });
  cache = null;
}
