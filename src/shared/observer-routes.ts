/**
 * CLAUDE_MEM_OBSERVER_ROUTES: sessions whose content must never reach the
 * normal observer model. CLAUDE_MEM_OBSERVER_REFUSAL_FALLBACKS only acts after
 * that model has read a batch and refused it in a form claude-mem recognises;
 * a route is decided before anything is sent.
 *
 * A JSON array (or the same as a JSON string), checked in order:
 *   {"name": "local", "session_models": ["lab/*"], "projects": ["*sandbox*"],
 *    "endpoints": [<CLAUDE_MEM_OBSERVER_FALLBACKS endpoint entries>]}
 * A session belongs to the first route one of whose globs matches its model or
 * its project: either list is enough. A route with neither is only reachable
 * through CLAUDE_MEM_OBSERVER_ROUTE in the session's environment.
 *
 * Every doubt is settled against the normal model. A route that cannot serve
 * blocks the sessions it matches, one whose globs cannot be read blocks every
 * session no earlier route took, and a value that is no list blocks them all.
 * Blocked work waits in the durable queue. Empty is off.
 */

import {
  NAME_PATTERN,
  parseEndpointEntries,
  type ObserverFallbackEndpoint,
} from './observer-fallbacks.js';

export const OBSERVER_ROUTES_SETTING = 'CLAUDE_MEM_OBSERVER_ROUTES';
/** Set in a session's environment to put that session on a route by name. */
export const OBSERVER_ROUTE_ENV = 'CLAUDE_MEM_OBSERVER_ROUTE';

/** Bounds on what one hook event may report about its session. */
export const MAX_REPORTED_SESSION_MODELS = 16;
export const MAX_REPORTED_MODEL_LENGTH = 200;

const ROUTE_FIELDS = new Set(['name', 'session_models', 'projects', 'endpoints']);

export interface ObserverRoute {
  /** Null when the name is missing, malformed or already taken. */
  name: string | null;
  /** The globs could not be read, so any session might be meant. */
  matchesEverySession: boolean;
  sessionModels: string[];
  projects: string[];
  endpoints: ObserverFallbackEndpoint[];
  /** Why the route cannot serve, else null. Never holds a key. */
  error: string | null;
}

export type ObserverRouteMatch = 'flag' | 'saved' | 'session_model' | 'project' | 'unreadable_globs';

export type ObserverRouteDecision =
  | { kind: 'none' }
  | { kind: 'route'; name: string; by: ObserverRouteMatch; unknownFlag?: string }
  /** `name` is the route the session belongs to when that much is known. */
  | { kind: 'blocked'; name: string | null; reason: string };

export interface ObserverRouteSignals {
  /** CLAUDE_MEM_OBSERVER_ROUTE of the session. */
  flag?: string | null;
  /** The route this session already matched. */
  saved?: string | null;
  /** Every model id the session is known to have used. */
  sessionModels?: readonly string[];
  projects?: readonly string[];
}

/** Off, exactly as if the setting did not exist. */
export function observerRoutesAreOff(raw: unknown): boolean {
  return raw === undefined || raw === null
    || (typeof raw === 'string' && raw.trim() === '')
    || (Array.isArray(raw) && raw.length === 0);
}

function unreadable(error: string): ObserverRoute {
  return { name: null, matchesEverySession: true, sessionModels: [], projects: [], endpoints: [], error };
}

function readGlobs(value: unknown): string[] | null {
  if (value === undefined) return [];
  if (!Array.isArray(value)) return null;
  const globs = value.map(item => (typeof item === 'string' ? item.trim() : ''));
  return globs.every(Boolean) ? globs : null;
}

export function parseObserverRoutes(raw: unknown): ObserverRoute[] {
  if (observerRoutesAreOff(raw)) return [];
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [unreadable(`${OBSERVER_ROUTES_SETTING} is not valid JSON`)];
    }
  }
  if (!Array.isArray(parsed)) return [unreadable(`${OBSERVER_ROUTES_SETTING} must be a JSON array of routes`)];

  const names = new Set<string>();
  return parsed.map((item: unknown, index): ObserverRoute => {
    const at = `${OBSERVER_ROUTES_SETTING} route ${index + 1}`;
    if (typeof item !== 'object' || item === null || Array.isArray(item)) return unreadable(`${at} must be an object`);
    const record = item as Record<string, unknown>;
    // A misspelled "session_models" would otherwise drop its globs in silence.
    const extra = Object.keys(record).find(field => !ROUTE_FIELDS.has(field));
    if (extra) return unreadable(`${at} has an unknown field "${extra}"`);
    const sessionModels = readGlobs(record.session_models);
    const projects = readGlobs(record.projects);
    if (!sessionModels || !projects) {
      return unreadable(`${at} needs "${sessionModels ? 'projects' : 'session_models'}" as an array of non-empty strings`);
    }

    const matcher = { matchesEverySession: false, sessionModels, projects };
    const broken = (name: string | null, error: string): ObserverRoute => ({ name, ...matcher, endpoints: [], error });
    const name = record.name;
    if (typeof name !== 'string' || !NAME_PATTERN.test(name)) {
      return broken(null, `${at} needs a "name" made of a-z, 0-9, ".", "_" or "-", starting with a letter or digit`);
    }
    if (names.has(name)) return broken(null, `${at} reuses the name "${name}"`);
    names.add(name);
    const endpoints = parseEndpointEntries(record.endpoints, `${OBSERVER_ROUTES_SETTING} route "${name}"`, 'the route cannot serve');
    if (!endpoints.ok) return broken(name, endpoints.error);
    if (endpoints.entries.length === 0) return broken(name, `${OBSERVER_ROUTES_SETTING} route "${name}" needs at least one endpoint`);
    return { name, ...matcher, endpoints: endpoints.entries, error: null };
  });
}

/** How a model id is compared: case and Claude Code's "[1m]" window suffix do not count. */
export function normalizeSessionModel(model: string): string {
  return model.trim().replace(/\[1m\]$/i, '').trim().toLowerCase();
}

/** `*` is any run of characters, "/" included, and `?` is one character. */
export function matchesGlob(glob: string, value: string): boolean {
  const pattern = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${pattern}$`, 's').test(value);
}

function matchRoute(route: ObserverRoute, signals: ObserverRouteSignals): ObserverRouteMatch | null {
  if (route.matchesEverySession) return 'unreadable_globs';
  const models = (signals.sessionModels ?? []).map(normalizeSessionModel).filter(Boolean);
  if (route.sessionModels.some(glob => models.some(model => matchesGlob(normalizeSessionModel(glob), model)))) return 'session_model';
  const projects = (signals.projects ?? []).map(project => project.trim().toLowerCase()).filter(Boolean);
  if (route.projects.some(glob => projects.some(project => matchesGlob(glob.toLowerCase(), project)))) return 'project';
  return null;
}

function serve(route: ObserverRoute, by: ObserverRouteMatch): ObserverRouteDecision {
  return route.error !== null || route.name === null
    ? { kind: 'blocked', name: route.name, reason: route.error ?? 'the route has no name' }
    : { kind: 'route', name: route.name, by };
}

/**
 * Where a session's observer work goes: the route its environment names, then
 * the one it already matched, then the first whose globs match. A name no route
 * has blocks the session, unless it already belongs to a route.
 */
export function decideObserverRoute(raw: unknown, signals: ObserverRouteSignals): ObserverRouteDecision {
  const routes = parseObserverRoutes(raw);
  const named = (name: string) => routes.find(route => route.name === name);
  // A list nobody can read explains a missing name better than "unknown" does.
  const missing = (reason: string) => routes.find(route => route.matchesEverySession)?.error ?? reason;

  const flag = signals.flag?.trim().toLowerCase();
  const flagged = flag ? named(flag) : undefined;
  if (flagged) return serve(flagged, 'flag');
  const saved = signals.saved?.trim();
  if (saved) {
    const route = named(saved);
    if (!route) return { kind: 'blocked', name: saved, reason: missing(`this session belongs to route "${saved}", which ${OBSERVER_ROUTES_SETTING} no longer has`) };
    const decision = serve(route, 'saved');
    return flag && decision.kind === 'route' ? { ...decision, unknownFlag: flag } : decision;
  }
  if (flag) return { kind: 'blocked', name: null, reason: missing(`${OBSERVER_ROUTE_ENV} "${flag}" is not a route in ${OBSERVER_ROUTES_SETTING}`) };

  for (const route of routes) {
    const by = matchRoute(route, signals);
    if (by) return serve(route, by);
  }
  return { kind: 'none' };
}
