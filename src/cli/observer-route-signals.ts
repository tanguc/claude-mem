// IO discipline (see src/shared/hook-io.ts): pure helper of the hook handlers.
import { existsSync } from 'fs';
import type { NormalizedHookInput } from './types.js';
import type { SpooledRouteSignals } from '../shared/hook-spool.js';
import { loadFromFileOnce } from '../shared/hook-settings.js';
import {
  MAX_REPORTED_MODEL_LENGTH,
  MAX_REPORTED_SESSION_MODELS,
  OBSERVER_ROUTE_ENV,
  OBSERVER_ROUTES_SETTING,
  observerRoutesAreOff,
} from '../shared/observer-routes.js';
import type { SettingsDefaults } from '../shared/SettingsDefaultsManager.js';
import { collectTranscriptModels } from '../shared/transcript-models.js';
import { logger } from '../utils/logger.js';

/**
 * What this event says about CLAUDE_MEM_OBSERVER_ROUTES: the models its session
 * has used lately and the route its environment names. The worker decides. Of
 * Claude Code's hooks only SessionStart carries the model, so the transcript is
 * read for it too. Empty while routes are off and no route is named.
 */
export function observerRouteSignals(
  input: NormalizedHookInput,
  source: { settings?: SettingsDefaults; env?: NodeJS.ProcessEnv } = {},
): SpooledRouteSignals {
  // The transcript watcher replays events of other sessions through the same
  // handlers (it sets their time), and its environment is not theirs.
  const isLiveHook = input.eventOccurredAtEpochMs === undefined;
  const env = isLiveHook ? source.env ?? process.env : {};
  const observerRoute = env[OBSERVER_ROUTE_ENV]?.trim();
  const settings = source.settings ?? loadFromFileOnce();
  const sessionModels = observerRoutesAreOff(settings[OBSERVER_ROUTES_SETTING] as unknown) ? [] : sessionModelsOf(input, env);
  return {
    ...(sessionModels.length > 0 ? { sessionModels } : {}),
    ...(observerRoute ? { observerRoute } : {}),
  };
}

function sessionModelsOf(input: NormalizedHookInput, env: NodeJS.ProcessEnv): string[] {
  const models: string[] = input.model ? [input.model] : [];
  for (const transcript of [subagentTranscript(input), input.transcriptPath]) {
    if (!transcript) continue;
    try {
      models.push(...collectTranscriptModels(transcript));
    } catch (error) {
      logger.warn('HOOK', 'Could not read the session model from the transcript', {
        sessionId: input.sessionId, error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // Only a session that has not answered yet: /model and --model override the variable.
  if (models.length === 0) models.push(...configuredModel(env));
  return [...new Set(models)]
    .filter(model => model.length <= MAX_REPORTED_MODEL_LENGTH)
    .slice(0, MAX_REPORTED_SESSION_MODELS);
}

/** A subagent's hook events name the main transcript; its own lies beside it. */
function subagentTranscript(input: NormalizedHookInput): string | undefined {
  if (!input.agentId || !input.transcriptPath?.endsWith('.jsonl') || !/^[\w-]+$/.test(input.agentId)) return undefined;
  const path = `${input.transcriptPath.slice(0, -'.jsonl'.length)}/subagents/agent-${input.agentId}.jsonl`;
  return existsSync(path) ? path : undefined;
}

function configuredModel(env: NodeJS.ProcessEnv): string[] {
  const configured = env.ANTHROPIC_MODEL?.trim();
  if (!configured) return [];
  // An alias such as "opus" is the id the environment maps it to.
  const alias = configured.replace(/\[1m\]$/i, '').toUpperCase();
  const mapped = /^[A-Z]+$/.test(alias) ? env[`ANTHROPIC_DEFAULT_${alias}_MODEL`]?.trim() : undefined;
  return mapped ? [mapped, configured] : [configured];
}
