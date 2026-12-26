import { asRecord } from './value';
import type { RouteModelSource, RouteTurn, RouteVerdict } from './types';

/**
 * The verdict a live capture reached for one answer, kept apart from the record history.
 * Saved conversations often do not keep resolved_model_slug, so a later reload of the same answer
 * can only learn about a reroute from this entry. It holds identifiers and model names only.
 */
export interface LiveRouteResult {
  conversationId: string;
  requestId: string;
  captureId: string;
  startedAt: string;
  verdict: RouteVerdict;
  requestedModel: string | null;
  routeModel: string | null;
  routeModelSources: RouteModelSource[];
}

export const MAX_LIVE_RESULTS = 2000;

const ROUTE_SOURCES = new Set<RouteModelSource>(['resolved_model_slug', 'server_ste_metadata.model_slug']);
const VERDICTS = new Set<RouteVerdict>(['normal', 'mismatch', 'conflict', 'auto_reasoning']);
const ID = /^[A-Za-z0-9_-]{1,128}$/;

function text(value: unknown, max = 256): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
}

function key(conversationId: string, requestId: string): string {
  return `${conversationId}\u0000${requestId}`;
}

/** A live record counts once the server itself reported a route; a stopped or failed stream still counts. */
export function liveResultOf(turn: RouteTurn): LiveRouteResult | null {
  if (turn.captureMode !== 'live' || !turn.conversationId || !turn.requestId) return null;
  if (!VERDICTS.has(turn.verdict)) return null;
  const routeModelSources = turn.routeModelSources.filter((source): source is RouteModelSource =>
    ROUTE_SOURCES.has(source as RouteModelSource));
  if (routeModelSources.length === 0) return null;
  return {
    conversationId: turn.conversationId,
    requestId: turn.requestId,
    captureId: turn.captureId,
    startedAt: turn.startedAt,
    verdict: turn.verdict,
    requestedModel: turn.requestedModel,
    routeModel: turn.routeModel,
    routeModelSources
  };
}

export function normalizeLiveResult(value: unknown): LiveRouteResult | null {
  const record = asRecord(value);
  const conversationId = text(record?.conversationId, 128);
  const requestId = text(record?.requestId, 128);
  const captureId = text(record?.captureId, 160);
  const startedAt = text(record?.startedAt, 64);
  const verdict = record?.verdict as RouteVerdict;
  if (!record || !conversationId || !requestId || !captureId || !startedAt || !ID.test(conversationId) || !ID.test(requestId) ||
    !Number.isFinite(Date.parse(startedAt)) || !VERDICTS.has(verdict)) return null;
  const routeModelSources = Array.isArray(record.routeModelSources)
    ? record.routeModelSources.filter((source): source is RouteModelSource => ROUTE_SOURCES.has(source as RouteModelSource))
    : [];
  if (routeModelSources.length === 0) return null;
  return {
    conversationId, requestId, captureId, startedAt, verdict,
    requestedModel: text(record.requestedModel), routeModel: text(record.routeModel),
    routeModelSources: [...new Set(routeModelSources)]
  };
}

export function normalizeLiveResults(value: unknown): LiveRouteResult[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const results: LiveRouteResult[] = [];
  for (const item of value) {
    const result = normalizeLiveResult(item);
    if (!result || seen.has(key(result.conversationId, result.requestId))) continue;
    seen.add(key(result.conversationId, result.requestId));
    results.push(result);
    if (results.length >= MAX_LIVE_RESULTS) break;
  }
  return results;
}

function same(a: LiveRouteResult, b: LiveRouteResult): boolean {
  return a.captureId === b.captureId && a.verdict === b.verdict && a.requestedModel === b.requestedModel &&
    a.routeModel === b.routeModel && a.routeModelSources.join() === b.routeModelSources.join();
}

/** Newest first. Returns the same array when nothing changed, so callers can skip a write. */
export function upsertLiveResult(results: LiveRouteResult[], result: LiveRouteResult): LiveRouteResult[] {
  const index = results.findIndex((item) => key(item.conversationId, item.requestId) === key(result.conversationId, result.requestId));
  if (index >= 0 && same(results[index]!, result)) return results;
  const rest = index >= 0 ? results.filter((_, position) => position !== index) : results;
  return [result, ...rest].slice(0, MAX_LIVE_RESULTS);
}

export type LiveResultIndex = Map<string, LiveRouteResult>;

export function indexLiveResults(results: LiveRouteResult[]): LiveResultIndex {
  return new Map(results.map((result) => [key(result.conversationId, result.requestId), result]));
}

/** The live result for the same answer as a reload record: same conversation and same request. */
export function findLiveResult(index: LiveResultIndex, turn: RouteTurn): LiveRouteResult | null {
  if (turn.captureMode !== 'reload' || !turn.conversationId || !turn.requestId) return null;
  return index.get(key(turn.conversationId, turn.requestId)) ?? null;
}

/**
 * A reload that cannot judge on its own shows the live verdict of the same answer only when
 * that live capture detected a reroute. Every other case keeps the reload's own result.
 */
export function linkedLiveResult(turn: RouteTurn | null): LiveRouteResult | null {
  if (turn?.captureMode !== 'reload' || turn.liveResult?.verdict !== 'mismatch') return null;
  if (turn.requestId !== turn.liveResult.requestId || turn.conversationId !== turn.liveResult.conversationId) return null;
  if (turn.verdict === 'unknown') return turn.liveResult;
  if (turn.verdict === 'work_unverifiable' && !turn.resolvedModelSlug &&
      turn.liveResult.routeModelSources.includes('resolved_model_slug')) return turn.liveResult;
  return null;
}

/** Seeds the list from the live records already in history, newest first. */
export function liveResultsFromTurns(turns: RouteTurn[]): LiveRouteResult[] {
  let results: LiveRouteResult[] = [];
  for (const turn of [...turns].sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt))) {
    const result = liveResultOf(turn);
    if (result) results = upsertLiveResult(results, result);
  }
  return results;
}
