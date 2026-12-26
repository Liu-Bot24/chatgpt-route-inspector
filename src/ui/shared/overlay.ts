import type { CaptureMode, RouteTurn, UiLanguage } from '../../core/types';
import { t, type TranslationKey } from './i18n';
import { assessRoute } from '../../core/assessment';

export function formatTime(value: string | null, language: UiLanguage): string {
  if (!value) return '—';
  return new Intl.DateTimeFormat(language === 'zh' ? 'zh-CN' : 'en-US', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'
  }).format(new Date(value));
}

export function overlayPrimaryRouteText(turn: RouteTurn, language: UiLanguage): string | null {
  const conflict = turn.verdict === 'conflict' || (turn.taskKind && assessRoute({ ...turn, taskKind: null }).verdict === 'conflict');
  return conflict ? t(language, 'result.routeConflict') : turn.routeModel;
}

/** Research stages stay in order, including a placeholder for an uncaptured stage. */
export function overlayRouteText(turn: RouteTurn | null, language: UiLanguage): string | null {
  if (!turn) return null;
  const route = overlayPrimaryRouteText(turn, language);
  if (turn.taskKind === 'deep_research') return `${route ?? '—'} / ${turn.researchReportModel ?? '—'}`;
  return route ?? t(language, 'value.unavailable');
}

/** True when the route came from a server route field, not from a model label. */
export function hasServerRoute(turn: RouteTurn): boolean {
  return turn.routeModelSources.some((source) => source === 'resolved_model_slug' || source === 'server_ste_metadata.model_slug');
}

/**
 * A match decided by resolved_model_slug reads "server matches"; one decided by
 * server_ste_metadata alone reads "no reroute field", since that field names the chosen
 * model even on a rerouted answer.
 */
export function normalResultKey(routeModelSources: readonly string[]): TranslationKey {
  return routeModelSources.includes('resolved_model_slug') ? 'result.normal' : 'result.noRerouteField';
}

/** Copy for a turn that has no verdict yet; a label alone never reads as a route report. */
export function unknownResultKey(turn: RouteTurn, mode: CaptureMode = turn.captureMode): TranslationKey {
  if (turn.routeModel && hasServerRoute(turn)) return 'result.routeRead';
  if (turn.errorCode === 'websocket_timeout') return 'result.captureTimeout';
  if (turn.modelLabel || turn.modelLabelConflict) {
    if (mode === 'reload') return 'result.reloadLabelOnly';
    return turn.phase === 'completed' || turn.phase === 'failed' ? 'result.serverMissing' : 'result.awaitingServer';
  }
  return turn.phase === 'completed' || turn.phase === 'failed' ? 'result.routeMissing' : 'result.capturing';
}

export interface OverlayVerdictCopy {
  label: string;
  tone: 'idle' | 'normal' | 'danger' | 'warn' | 'auto' | 'neutral' | 'task';
}

export function overlayVerdictCopy(
  turn: RouteTurn | null,
  mode: CaptureMode,
  language: UiLanguage
): OverlayVerdictCopy {
  if (!turn) return { label: t(language, mode === 'live' ? 'result.waitingNext' : 'result.waitingReload'), tone: 'idle' };
  if (turn.verdict === 'image_generation') return { label: t(language, 'result.imageGeneration'), tone: 'task' };
  if (turn.verdict === 'deep_research') return { label: t(language, 'result.deepResearch'), tone: 'task' };
  if (turn.verdict === 'auto_reasoning') return { label: t(language, 'result.autoReasoning'), tone: 'auto' };
  if (turn.verdict === 'work_unverifiable') return { label: t(language, 'result.workUnverifiable'), tone: 'neutral' };
  if (turn.verdict === 'normal') return { label: t(language, normalResultKey(turn.routeModelSources)), tone: 'normal' };
  if (turn.verdict === 'mismatch') return { label: t(language, 'result.mismatchDetected'), tone: 'danger' };
  if (turn.verdict === 'conflict') return { label: t(language, 'result.actualRouteConflict'), tone: 'danger' };
  return { label: t(language, unknownResultKey(turn, mode)), tone: 'warn' };
}
