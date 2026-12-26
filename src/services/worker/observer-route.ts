import type { ActiveSession } from '../worker-types.js';
import type { SessionStore } from '../sqlite/SessionStore.js';
import { SettingsDefaultsManager } from '../../shared/SettingsDefaultsManager.js';
import { paths } from '../../shared/paths.js';
import { routeChainEntry, routeOfChainEntry } from '../../shared/observer-fallbacks.js';
import {
  decideObserverRoute,
  OBSERVER_ROUTES_SETTING,
  observerRoutesAreOff,
  parseObserverRoutes,
  type ObserverRoute,
  type ObserverRouteDecision,
} from '../../shared/observer-routes.js';
import { logger } from '../../utils/logger.js';
import type { ProviderSelection } from './provider-dispatch.js';

/** What a session has told the worker about its CLAUDE_MEM_OBSERVER_ROUTES route, for this worker's lifetime. */
export interface ObserverRoutingState {
  /** CLAUDE_MEM_OBSERVER_ROUTE of the session. */
  flag?: string;
  /** Every model id its events reported. */
  sessionModels: Set<string>;
  /** Why its work may go nowhere right now, else null. */
  blocked: string | null;
  /** Lines already logged for this session, so a condition is reported once. */
  logged: Set<string>;
}

/** What one hook event reports; see src/cli/observer-route-signals.ts. */
export interface ObserverRouteReport {
  sessionModels?: string[];
  observerRoute?: string;
  /** The project the event came from, when it differs from the session's. */
  project?: string;
}

export function readObserverRoutesSetting(): unknown {
  return SettingsDefaultsManager.loadFromFile(paths.settings())[OBSERVER_ROUTES_SETTING] as unknown;
}

/** The route as configured now, or undefined when it is gone or cannot serve. */
export function findServingRoute(name: string): ObserverRoute | undefined {
  return parseObserverRoutes(readObserverRoutesSetting()).find(route => route.name === name && route.error === null);
}

function logOnce(state: ObserverRoutingState, key: string, log: () => void): void {
  if (state.logged.has(key)) return;
  state.logged.add(key);
  log();
}

/**
 * Decide the session's route from everything known about it, and remember a
 * match in the database so it outlives this worker. Synchronous: ingest calls
 * it before it buffers an event, so a running generator can never claim an
 * event of a session that has left the normal model.
 */
export function settleObserverRoute(
  session: ActiveSession,
  store: () => SessionStore,
  report: ObserverRouteReport = {},
): ObserverRouteDecision {
  const raw = readObserverRoutesSetting();
  const flag = report.observerRoute?.trim() || session.observerRouting?.flag;
  if (observerRoutesAreOff(raw) && !flag && !session.observerRoute) {
    session.observerRouting = undefined;
    return { kind: 'none' };
  }

  const state = session.observerRouting ??= { sessionModels: new Set(), blocked: null, logged: new Set() };
  state.flag = flag;
  for (const model of report.sessionModels ?? []) state.sessionModels.add(model);
  const sessionModels = [...state.sessionModels, session.observerModel, session.observedModel]
    .filter((model): model is string => Boolean(model));
  const decision = decideObserverRoute(raw, {
    flag,
    saved: session.observerRoute,
    sessionModels,
    projects: [session.project, report.project].filter((project): project is string => Boolean(project)),
  });

  const sessionId = session.sessionDbId;
  const name = decision.kind === 'none' ? null : decision.name;
  if (name !== null && name !== session.observerRoute) {
    session.observerRoute = name;
    try {
      store().setSessionObserverRoute(sessionId, name);
    } catch (error) {
      logger.error('SESSION', 'Could not save the observer route of a session; it holds until this worker stops', {
        sessionId, route: name,
      }, error instanceof Error ? error : new Error(String(error)));
    }
    logger.info('SESSION', `Session belongs to observer route "${name}" from now on`, {
      sessionId, route: name, ...(decision.kind === 'route' ? { matchedBy: decision.by } : {}),
    });
  }

  state.blocked = decision.kind === 'blocked' ? decision.reason : null;
  if (decision.kind === 'blocked') {
    logOnce(state, decision.reason, () => logger.error('SESSION',
      `Observer work of this session is withheld from every model and stays queued: ${decision.reason}`, { sessionId, route: name }));
  } else if (decision.kind === 'route' && decision.unknownFlag) {
    logOnce(state, 'unknown_flag', () => logger.error('SESSION',
      `CLAUDE_MEM_OBSERVER_ROUTE "${decision.unknownFlag}" is not a route in ${OBSERVER_ROUTES_SETTING}; the session stays on route "${decision.name}"`, { sessionId }));
  } else if (decision.kind === 'none' && sessionModels.length === 0) {
    logOnce(state, 'model_unknown', () => logger.warn('SESSION',
      'Observer routes are configured, but this session reported no model; only its project was matched', { sessionId }));
  }
  return decision;
}

/** The dispatch of a routed session: its route's endpoints and nothing after them. */
export function selectionForRoute(route: string): ProviderSelection {
  return { provider: 'openai-compatible', gatewayProbeClaimId: null, chainEntry: routeChainEntry(route) };
}

/**
 * Whether a run on `chainEntry` may take this session's work: a routed session
 * on its own route, any other session off every route. The last check before
 * a message is claimed, whatever dispatch decided when the run started.
 */
export function runMayServeSession(session: ActiveSession, chainEntry: string | null | undefined): boolean {
  if (session.observerRouting?.blocked) return false;
  return routeOfChainEntry(chainEntry) === (session.observerRoute ?? null);
}
