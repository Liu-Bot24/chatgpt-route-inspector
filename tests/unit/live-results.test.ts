import { describe, expect, it } from 'vitest';
import { createTurn } from '../../src/core/turns';
import {
  findLiveResult, indexLiveResults, linkedLiveResult, liveResultOf, liveResultsFromTurns, MAX_LIVE_RESULTS,
  normalizeLiveResults, upsertLiveResult, type LiveRouteResult
} from '../../src/core/live-results';
import { migrateStoredTurn } from '../../src/core/migration';
import { sanitizeTurn, buildMarkdownReport } from '../../src/core/privacy';
import { DEFAULT_SETTINGS, type InspectorState } from '../../src/core/types';

const base = { observedAt: '2026-12-06T20:57:18.000Z', requestId: '5eea3c0a-f22e-4a72-8181-7473cc134147', conversationId: '6b15cc2e-ea60-83e9-a7a1-12f643b40b45' };
// The 2026-12-06 reroute: the live stream was stopped by the user, so the record ended as failed.
const live = createTurn({ ...base, captureId: 'live', tabId: 1, source: 'page_fetch', captureMode: 'live', phase: 'failed',
  errorCode: 'stream_aborted', requestedModel: 'gpt-6-pro', resolvedModelSlug: 'gpt-6-mini', responseModelSlug: 'gpt-6-pro' });
const reload = createTurn({ ...base, observedAt: '2026-12-06T21:43:13.000Z', captureId: 'reload:0', tabId: 2,
  source: 'conversation_record', captureMode: 'reload', phase: 'completed', responseModelSlug: 'gpt-6-pro' });

describe('live results for reload records', () => {
  it('keeps a reroute from a stopped live stream and finds it from a reload in another tab', () => {
    const result = liveResultOf(live)!;
    expect(result).toMatchObject({ verdict: 'mismatch', requestedModel: 'gpt-6-pro', routeModel: 'gpt-6-mini',
      routeModelSources: ['resolved_model_slug'] });
    expect(findLiveResult(indexLiveResults([result]), reload)).toEqual(result);
    expect(findLiveResult(indexLiveResults([result]), { ...reload, requestId: 'other' })).toBeNull();
    expect(findLiveResult(indexLiveResults([result]), { ...reload, conversationId: 'other' })).toBeNull();
    expect(findLiveResult(indexLiveResults([result]), live)).toBeNull();
  });

  it('records only live verdicts the server reported, never a label alone or a reload', () => {
    const labelOnly = createTurn({ ...base, captureId: 'l', source: 'page_fetch', captureMode: 'live', phase: 'completed',
      requestedModel: 'gpt-6-pro', responseModelSlug: 'gpt-6-mini' });
    expect(labelOnly.verdict).toBe('mismatch');
    expect(liveResultOf(labelOnly)).toBeNull();
    expect(liveResultOf(reload)).toBeNull();
    expect(liveResultOf({ ...live, requestId: null })).toBeNull();
    const normal = createTurn({ ...base, captureId: 'n', source: 'page_fetch', captureMode: 'live', phase: 'completed',
      requestedModel: 'gpt-6-2', serverModelSlug: 'gpt-6-2' });
    expect(liveResultOf(normal)).toMatchObject({ verdict: 'normal', routeModelSources: ['server_ste_metadata.model_slug'] });
  });

  it('keeps one entry per answer, newest first, and stays within its limit', () => {
    const first = liveResultOf(live)!;
    const list = upsertLiveResult([], first);
    expect(upsertLiveResult(list, { ...first })).toBe(list);
    const many = Array.from({ length: MAX_LIVE_RESULTS + 5 }, (_, i) => ({ ...first, requestId: `r${i}` }));
    let results: LiveRouteResult[] = [];
    for (const item of many) results = upsertLiveResult(results, item);
    expect(results).toHaveLength(MAX_LIVE_RESULTS);
    expect(results[0]?.requestId).toBe(`r${MAX_LIVE_RESULTS + 4}`);
    expect(normalizeLiveResults([...results, { bogus: true }, { ...first, verdict: 'unknown' }])).toHaveLength(MAX_LIVE_RESULTS);
  });

  it('seeds from live records already in history', () => {
    expect(liveResultsFromTurns([reload, live])).toEqual([liveResultOf(live)]);
  });

  it('shows the live verdict only on a reload that cannot judge on its own', () => {
    const linked = { ...reload, liveResult: liveResultOf(live)! };
    expect(reload.verdict).toBe('unknown');
    expect(linkedLiveResult(linked)?.routeModel).toBe('gpt-6-mini');
    expect(linkedLiveResult({ ...linked, verdict: 'image_generation' })).toBeNull();
    expect(linkedLiveResult({ ...live, liveResult: liveResultOf(live)! })).toBeNull();
    // Only a live reroute stands in for the reload; a live match or other verdict does not.
    for (const verdict of ['normal', 'conflict', 'auto_reasoning'] as const) {
      expect(linkedLiveResult({ ...reload, liveResult: { ...liveResultOf(live)!, verdict } })).toBeNull();
    }
    // A reload that judged on its own (saved resolved_model_slug) keeps its own verdict.
    expect(linkedLiveResult({ ...linked, verdict: 'normal' })).toBeNull();
  });

  it('links a Work reload only to an explicit reroute of that answer when no resolved model was saved', () => {
    const model = 'gpt-6.3-astra-wm';
    const result = liveResultOf(createTurn({ ...base, captureId: 'work', source: 'page_websocket',
      captureMode: 'live', phase: 'completed', requestedModel: model, resolvedModelSlug: 'gpt-6-mini' }))!;
    expect(result?.verdict).toBe('mismatch');
    const work = createTurn({ ...base, captureId: 'work:0', source: 'conversation_record', captureMode: 'reload',
      phase: 'completed', responseModelSlug: model });
    const linked = { ...work, liveResult: result };
    expect(linkedLiveResult(linked)).toEqual(result);
    expect(linkedLiveResult({ ...linked, requestId: 'another-answer' })).toBeNull();
    expect(linkedLiveResult({ ...linked, conversationId: 'another-thread' })).toBeNull();
    expect(linkedLiveResult({ ...linked, resolvedModelSlug: model })).toBeNull();
    expect(linkedLiveResult({ ...linked, liveResult: { ...result, routeModelSources: ['server_ste_metadata.model_slug'] } })).toBeNull();
  });

  it('survives storage migration and is redacted in exports', () => {
    const linked = { ...reload, liveResult: liveResultOf(live)! };
    expect(migrateStoredTurn(JSON.parse(JSON.stringify(linked)))?.liveResult).toEqual(linked.liveResult);
    const exported = sanitizeTurn(linked);
    expect(JSON.stringify(exported)).not.toContain(base.conversationId);
    expect(JSON.stringify(exported)).not.toContain(base.requestId);
    expect(sanitizeTurn(linked, true).liveResult?.requestId).toBe(base.requestId);
    const state = { revision: 1, turns: [linked], powReadings: [], settings: { ...DEFAULT_SETTINGS, uiLanguage: 'zh' as const },
      parserHealth: { lastSuccessAt: null, lastFailureAt: null, consecutiveFailures: 0 } } satisfies InspectorState;
    expect(buildMarkdownReport(state, 'zh')).toContain('| gpt-6-pro | gpt-6-pro | gpt-6-mini | resolved_model_slug（实时捕获时） | mismatch（实时捕获时） |');
  });
});
