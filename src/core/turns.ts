import { assessRoute } from './assessment';
import { normalizeUsageQuota } from './usage-quota';
import {
  EMPTY_QUOTA_FIELDS,
  EMPTY_ROUTE_FIELDS,
  ROUTE_SCHEMA,
  ROUTE_SCHEMA_VERSION,
  type RouteAssessment,
  type RouteFields,
  type RouteObservation,
  type RouteTurn
} from './types';

function duration(startedAt: string, completedAt: string | null): number | null {
  if (!completedAt) return null;
  const value = Date.parse(completedAt) - Date.parse(startedAt);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

const taskFieldKeys: Array<keyof RouteFields> = ['taskKind', 'researchReportModel', 'researchWidgetId', 'researchMessageId'];
const quotaFieldKeys = Object.keys(EMPTY_QUOTA_FIELDS) as Array<keyof RouteFields>;
const otherFieldKeys = (Object.keys(EMPTY_ROUTE_FIELDS) as Array<keyof RouteFields>)
  .filter(key => !Object.hasOwn(EMPTY_QUOTA_FIELDS, key) && !taskFieldKeys.includes(key));
const observationKeys = [...taskFieldKeys, ...otherFieldKeys];
const mergeKeys = [...taskFieldKeys, ...quotaFieldKeys, ...otherFieldKeys];

function fieldsFromObservation(observation: Partial<RouteFields>): RouteFields {
  const fields: RouteFields = { ...EMPTY_ROUTE_FIELDS, ...normalizeUsageQuota(observation) };
  observationKeys.forEach(<K extends keyof RouteFields>(key: K) => {
    const value = observation[key];
    if (value !== undefined) fields[key] = value;
  });
  return fields;
}

function assessTurn(
  fields: RouteFields,
  captureMode: RouteObservation['captureMode'],
  phase: RouteObservation['phase'],
  sources: RouteObservation['source'][]
): RouteAssessment {
  const assessment = assessRoute(fields);
  // No verified Work-specific conversation_mode.kind is available in captures yet.
  // The model slug's -wm suffix is the explicit Work signal; it also covers reload
  // records, where the assistant metadata label can be the only available field.
  const workModel = [fields.requestedModel, fields.resolvedModelSlug, fields.serverModelSlug,
    fields.responseModelSlug, fields.domModelSlug].some((model) => /-wm$/i.test(model?.trim() ?? ''));
  if (phase === 'completed' && workModel) {
    return {
      ...assessment,
      verdict: 'work_unverifiable',
      reasons: ['检测到 -wm Work 模型；网页版 Work 模式的响应字段不足以判断降级，请按 Codex 排查']
    };
  }
  // This is a limited-sample signal about completed network responses, not a route mismatch.
  // Preserve explicit conflicts, mismatches and auto-reasoning over the weaker signal.
  const hasNetworkResponse = captureMode === 'live'
    ? sources.some((source) => source === 'page_fetch' || source === 'page_websocket')
    : sources.includes('conversation_record');
  const hasResponseModelEvidence = Boolean(fields.serverModelSlug?.trim() || fields.responseModelSlug?.trim());
  if (phase !== 'completed' || !hasNetworkResponse || !hasResponseModelEvidence ||
      fields.resolvedModelSlug?.trim() ||
      (assessment.verdict !== 'normal' && assessment.verdict !== 'unknown')) return assessment;
  return {
    ...assessment,
    verdict: 'suspected_downgrade',
    reasons: [...assessment.reasons, '已完成的响应缺少 resolved_model_slug；有限样本提示可能发生降级']
  };
}

export function createTurn(observation: RouteObservation): RouteTurn {
  const fields = fieldsFromObservation(observation);
  const completedAt = observation.completedAt ?? null;
  const startedAt = observation.startedAt ?? observation.observedAt;
  return {
    schema: ROUTE_SCHEMA,
    schemaVersion: ROUTE_SCHEMA_VERSION,
    captureId: observation.captureId,
    ...(observation.captureContextId ? { captureContextId: observation.captureContextId } : {}),
    sources: [observation.source],
    captureMode: observation.captureMode,
    phase: observation.phase,
    tabId: observation.tabId ?? null,
    pageUrl: observation.pageUrl ?? null,
    networkRequestId: observation.networkRequestId ?? null,
    observedAt: observation.observedAt,
    startedAt,
    completedAt,
    durationMs: duration(startedAt, completedAt),
    errorCode: observation.errorCode ?? null,
    ...fields,
    ...assessTurn(fields, observation.captureMode, observation.phase, [observation.source])
  };
}

const phaseRank = {
  requested: 0,
  responding: 1,
  completed: 2,
  failed: 2
} as const;

function monotonicPhase(current: RouteTurn['phase'], incoming: RouteObservation['phase']): RouteTurn['phase'] {
  return phaseRank[incoming] >= phaseRank[current] ? incoming : current;
}

export function mergeTurn(turn: RouteTurn, observation: RouteObservation): RouteTurn {
  const stale = Date.parse(observation.observedAt) < Date.parse(turn.observedAt);
  const pick = <T>(current: T | null, incoming: T | null): T | null =>
    stale ? current ?? incoming : incoming ?? current;
  const fields = fieldsFromObservation(observation);
  mergeKeys.forEach(<K extends keyof RouteFields>(key: K) => {
    fields[key] = pick(turn[key], fields[key]);
  });
  const completedAt = pick(turn.completedAt, observation.completedAt ?? null);
  const phase = stale ? turn.phase : monotonicPhase(turn.phase, observation.phase);
  const sources = [...new Set([...turn.sources, observation.source])];
  return {
    ...turn,
    ...fields,
    ...assessTurn(fields, observation.captureMode, phase, sources),
    sources,
    captureMode: observation.captureMode,
    phase,
    tabId: observation.tabId ?? turn.tabId,
    pageUrl: pick(turn.pageUrl, observation.pageUrl ?? null),
    networkRequestId: pick(turn.networkRequestId, observation.networkRequestId ?? null),
    observedAt: stale ? turn.observedAt : observation.observedAt,
    completedAt,
    durationMs: duration(turn.startedAt, completedAt),
    errorCode: pick(turn.errorCode, observation.errorCode ?? null)
  };
}

export function upsertTurn(turns: RouteTurn[], observation: RouteObservation): RouteTurn[] {
  const index = turns.findIndex((turn) =>
    turn.tabId === (observation.tabId ?? null) && turn.captureMode === observation.captureMode &&
    turn.captureContextId === observation.captureContextId &&
    (turn.captureId === observation.captureId ||
    (
      observation.requestId !== undefined && observation.requestId !== null &&
      turn.requestId === observation.requestId &&
      observation.conversationId !== undefined && observation.conversationId !== null &&
      turn.conversationId === observation.conversationId))
  );
  if (index === -1) return [createTurn(observation), ...turns].sort(newestCaptureFirst);
  const copy = [...turns];
  const existing = copy[index];
  if (!existing) return [createTurn(observation), ...turns];
  copy[index] = mergeTurn(existing, observation);
  return copy.sort(newestCaptureFirst);
}

export function newestCaptureFirst(a: RouteTurn, b: RouteTurn): number {
  return Date.parse(b.startedAt) - Date.parse(a.startedAt);
}
