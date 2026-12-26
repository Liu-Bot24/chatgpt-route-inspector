import { describe, expect, it } from 'vitest';
import { createTurn, mergeTurn, upsertTurn } from '../../src/core/turns';

const request = {
  captureId: 'capture-1', source: 'page_fetch' as const, captureMode: 'live' as const,
  phase: 'requested' as const, observedAt: '2026-08-11T01:00:00.000Z',
  startedAt: '2026-08-11T01:00:00.000Z', requestedModel: 'gpt-5-6-pro',
  conversationId: 'conv-1'
};

describe('route turn correlation', () => {
  it('keeps an auto request as auto reasoning after a free-account mini response completes', () => {
    const autoRequest = createTurn({ ...request, requestedModel: 'auto' });
    expect(autoRequest.verdict).toBe('unknown');
    const response = mergeTurn(autoRequest, {
      captureId: request.captureId, source: 'page_fetch', captureMode: 'live', phase: 'completed',
      observedAt: '2026-08-11T01:00:02.000Z', serverModelSlug: 'gpt-5-6-t-mini',
      responseModelSlug: 'gpt-5-6-t-mini'
    });
    expect(response).toMatchObject({ requestedModel: 'auto', routeModel: 'gpt-5-6-t-mini',
      verdict: 'auto_reasoning', routeModelSources: ['server_ste_metadata.model_slug'] });
  });

  it('marks completed -wm Work responses as unverifiable in live and reload without changing route fields', () => {
    const live = createTurn({ ...request, phase: 'completed', requestedModel: 'gpt-6-astra-wm',
      serverModelSlug: 'gpt-6-astra-wm' });
    expect(live).toMatchObject({ verdict: 'work_unverifiable', routeModel: 'gpt-6-astra-wm' });
    const reload = createTurn({ ...request, source: 'conversation_record', captureMode: 'reload',
      phase: 'completed', requestedModel: null, responseModelSlug: 'GPT-6-ASTRA-WM' });
    expect(reload).toMatchObject({ verdict: 'work_unverifiable', routeModel: 'gpt-6-astra-wm',
      routeModelSources: ['assistant.metadata.model_slug'] });
    expect(createTurn({ ...request, source: 'conversation_record', captureMode: 'reload',
      phase: 'completed', requestedModel: null, responseModelSlug: 'gpt-6-astra-wm-preview',
      resolvedModelSlug: 'gpt-6-astra-wm-preview' }).verdict).toBe('normal');
    expect(createTurn({ ...request, phase: 'responding', requestedModel: 'gpt-6-astra-wm',
      serverModelSlug: 'gpt-6-astra-wm' }).verdict).toBe('normal');
  });

  it('keeps an explicit Work reroute and its reasons through completion and reload', () => {
    const model = 'gpt-6.3-astra-wm';
    const evidence = { ...request, requestedModel: model, responseModelSlug: model, serverModelSlug: model,
      resolvedModelSlug: 'gpt-6-mini' };
    const live = createTurn({ ...evidence, phase: 'responding' });
    expect(live.verdict).toBe('mismatch');
    const completed = mergeTurn(live, { ...request, requestedModel: model, phase: 'completed' });
    expect(completed).toMatchObject({ verdict: 'mismatch', routeModel: 'gpt-6-mini',
      routeModelSources: ['resolved_model_slug'], reasons: live.reasons });
    const reload = createTurn({ ...evidence, source: 'conversation_record', captureMode: 'reload',
      phase: 'completed', requestedModel: null });
    expect(reload.verdict).toBe('mismatch');
    expect(reload.reasons.join(' ')).toContain('resolved_model_slug');
    expect(createTurn({ ...evidence, phase: 'completed', taskKind: 'image_generation' }).verdict).toBe('image_generation');
  });

  it('does not infer a Work reroute from a different assistant label alone', () => {
    const labels = { ...request, requestedModel: 'gpt-6.3-astra-wm', responseModelSlug: 'gpt-6-mini' };
    expect(createTurn({ ...labels, phase: 'responding' }).verdict).not.toBe('mismatch');
    expect(createTurn({ ...labels, phase: 'completed' }).verdict).toBe('work_unverifiable');
    expect(createTurn({ ...labels, responseModelSlug: labels.requestedModel, serverModelSlug: labels.requestedModel,
      phase: 'completed' }).verdict).toBe('work_unverifiable');
    expect(createTurn({ ...labels, resolvedModelSlug: labels.requestedModel, phase: 'completed' }).verdict).toBe('work_unverifiable');
    expect(createTurn({ ...request, resolvedModelSlug: 'gpt-6.3-astra-wm', phase: 'completed' }).verdict).toBe('mismatch');
  });

  it('never turns a missing resolved_model_slug into a verdict, live or reload', () => {
    const evidence = { ...request, phase: 'completed' as const, serverModelSlug: 'gpt-5-6-pro' };
    expect(createTurn(evidence).verdict).toBe('normal');
    expect(createTurn({ ...evidence, phase: 'responding' }).verdict).toBe('normal');
    expect(createTurn({ ...evidence, phase: 'failed' }).verdict).toBe('normal');
    expect(createTurn({ ...evidence, resolvedModelSlug: 'gpt-5-6-pro' }).verdict).toBe('normal');
    expect(createTurn({ ...evidence, source: 'conversation_record', captureMode: 'reload' }).verdict).toBe('normal');
    expect(createTurn({ ...evidence, source: 'conversation_record', captureMode: 'reload', requestedModel: null }).verdict).toBe('unknown');
    expect(createTurn({ ...evidence, source: 'conversation_record', captureMode: 'reload', requestedModel: null, resolvedModelSlug: 'gpt-5-6-pro' }).verdict).toBe('unknown');
    expect(createTurn({ ...evidence, source: 'conversation_record', captureMode: 'reload', requestedModel: null, serverModelSlug: null, responseModelSlug: 'gpt-5-6-pro' }).verdict).toBe('unknown');
    expect(createTurn({ ...evidence, source: 'conversation_record', captureMode: 'reload', requestedModel: null, serverModelSlug: null }).verdict).toBe('unknown');
    expect(createTurn({ ...evidence, source: 'assistant_dom' }).verdict).toBe('normal');
    expect(createTurn({ ...evidence, requestedModel: null }).verdict).toBe('unknown');
    expect(createTurn({ ...request, phase: 'completed' }).verdict).toBe('unknown');
  });

  it('preserves stronger route verdicts and corrects the suspicion if later evidence arrives', () => {
    const evidence = { ...request, phase: 'completed' as const, serverModelSlug: 'gpt-5-6-pro' };
    expect(createTurn({ ...evidence, serverModelSlug: 'gpt-5-5-mini' }).verdict).toBe('mismatch');
    expect(createTurn({ ...evidence, responseModelSlug: 'gpt-5-5-mini' }).verdict).toBe('conflict');
    expect(createTurn({ ...evidence, serverModelSlug: 'gpt-5-6-auto-thinking' }).verdict).toBe('auto_reasoning');
    const matched = createTurn(evidence);
    expect(mergeTurn(matched, {
      captureId: request.captureId, source: 'page_websocket', captureMode: 'live', phase: 'completed',
      observedAt: '2026-08-11T01:00:02.000Z', resolvedModelSlug: 'gpt-5-6-pro'
    }).verdict).toBe('normal');
  });

  it('creates a pending unknown turn and calculates duration when completed', () => {
    const initial = createTurn(request);
    expect(initial).toMatchObject({ verdict: 'unknown', phase: 'requested', durationMs: null, captureMode: 'live' });
    const completed = mergeTurn(initial, {
      captureId: 'capture-1', source: 'page_fetch', captureMode: 'live', phase: 'completed',
      observedAt: '2026-08-11T01:00:02.500Z', completedAt: '2026-08-11T01:00:02.500Z',
      resolvedModelSlug: 'gpt-5-5-mini', serverModelSlug: 'gpt-5-5-mini', requestId: 'req-1'
    });
    expect(completed).toMatchObject({
      verdict: 'mismatch', routeModel: 'gpt-5-5-mini', durationMs: 2500, requestId: 'req-1'
    });
  });

  it('keeps live and reload observations separate even when request ids match', () => {
    let turns = upsertTurn([], {
      ...request, captureId: 'stream', requestId: 'req-shared', phase: 'completed',
      completedAt: '2026-08-11T01:00:01.000Z', resolvedModelSlug: 'gpt-5-5-mini'
    });
    turns = upsertTurn(turns, {
      captureId: 'record', source: 'conversation_record', captureMode: 'reload', phase: 'completed',
      observedAt: '2026-08-11T01:00:03.000Z', requestId: 'req-shared', responseModelSlug: 'gpt-5-5-mini'
    });
    expect(turns).toHaveLength(2);
    expect(turns.map((turn) => turn.captureMode).sort()).toEqual(['live', 'reload']);
  });

  it('still correlates two live observations by request id', () => {
    const turns = upsertTurn([createTurn({ ...request, requestId: 'req-shared' })], {
      captureId: 'second-live', source: 'page_fetch', captureMode: 'live', phase: 'completed',
      observedAt: '2026-08-11T01:00:01.000Z', requestId: 'req-shared', conversationId: 'conv-1',
      resolvedModelSlug: 'gpt-5-6-pro'
    });
    expect(turns).toHaveLength(1);
    expect(turns[0]?.sources).toEqual(['page_fetch']);
  });

  it('does not merge a shared request id across conversations', () => {
    const turns = upsertTurn([createTurn({ ...request, requestId: 'req-shared' })], {
      captureId: 'other-conversation', source: 'page_fetch', captureMode: 'live', phase: 'completed',
      observedAt: '2026-08-11T01:00:01.000Z', requestId: 'req-shared', conversationId: 'conv-2',
      resolvedModelSlug: 'gpt-5-6-pro'
    });
    expect(turns).toHaveLength(2);
  });

  it('merges WebSocket fields by capture id without regressing a completed phase', () => {
    const completed = createTurn({
      ...request, phase: 'completed', completedAt: '2026-08-11T01:00:01.000Z'
    });
    const merged = mergeTurn(completed, {
      captureId: request.captureId, source: 'page_websocket', captureMode: 'live', phase: 'responding',
      observedAt: '2026-08-11T01:00:02.000Z', resolvedModelSlug: 'gpt-5-5-mini'
    });
    expect(merged).toMatchObject({
      phase: 'completed', routeModel: 'gpt-5-5-mini', verdict: 'mismatch',
      sources: ['page_fetch', 'page_websocket']
    });
  });

  it('keeps unrelated captures separate and handles invalid durations', () => {
    const turns = upsertTurn([createTurn(request)], {
      captureId: 'capture-2', source: 'page_fetch', captureMode: 'live', phase: 'failed',
      observedAt: 'bad-date', completedAt: 'also-bad'
    });
    expect(turns).toHaveLength(2);
    expect(turns.find((turn) => turn.captureId === 'capture-2')?.durationMs).toBeNull();
  });
});

describe('reroute rule: resolved_model_slug first, then server_ste_metadata', () => {
  const live = { captureId: 'rule-live', source: 'page_fetch' as const, captureMode: 'live' as const,
    phase: 'completed' as const, observedAt: '2026-12-07T00:00:00.000Z', requestedModel: 'gpt-6-pro' };
  const reload = { captureId: 'rule-reload', source: 'conversation_record' as const, captureMode: 'reload' as const,
    phase: 'completed' as const, observedAt: '2026-12-07T00:00:00.000Z', responseModelSlug: 'gpt-6-pro' };
  it('live: resolved_model_slug decides over server_ste_metadata and the label', () => {
    expect(createTurn({ ...live, resolvedModelSlug: 'gpt-6-mini', serverModelSlug: 'gpt-6-pro', responseModelSlug: 'gpt-6-pro' }))
      .toMatchObject({ verdict: 'mismatch', routeModel: 'gpt-6-mini', routeModelSources: ['resolved_model_slug'] });
    expect(createTurn({ ...live, resolvedModelSlug: 'gpt-6-pro', serverModelSlug: 'gpt-6-pro' }).verdict).toBe('normal');
  });
  it('live: without resolved_model_slug, server_ste_metadata decides', () => {
    expect(createTurn({ ...live, serverModelSlug: 'gpt-6-mini' })).toMatchObject({ verdict: 'mismatch', routeModel: 'gpt-6-mini' });
    expect(createTurn({ ...live, serverModelSlug: 'gpt-6-pro' })).toMatchObject({ verdict: 'normal',
      routeModelSources: ['server_ste_metadata.model_slug'] });
  });
  it('reload: a kept resolved_model_slug is judged against the answer label', () => {
    expect(createTurn({ ...reload, resolvedModelSlug: 'gpt-6-mini' }))
      .toMatchObject({ verdict: 'mismatch', routeModel: 'gpt-6-mini', modelLabel: 'gpt-6-pro' });
    expect(createTurn({ ...reload, responseModelSlug: 'gpt-5-6-pro', resolvedModelSlug: 'gpt-5-6-pro' }))
      .toMatchObject({ verdict: 'normal', routeModel: 'gpt-5-6-pro', routeModelSources: ['resolved_model_slug'] });
  });
  it('reload: without resolved_model_slug the label alone is no verdict', () => {
    expect(createTurn(reload)).toMatchObject({ verdict: 'unknown', routeModelSources: ['assistant.metadata.model_slug'] });
  });
});
