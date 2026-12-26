import { expect, it } from 'vitest';
import type { RouteObservation } from '../../src/core/types';

function samples() {
  let n = 0x73ab21ef;
  return Array.from({ length: 64 }, (_, i) => {
    n = (Math.imul(n, 1664525) + 1013904223) >>> 0;
    return { id: n.toString(36) + '-' + i, n, i };
  });
}
function observation(id: string, n: number): RouteObservation {
  return { captureId: id, requestId: 'req-' + id, conversationId: 'conv-' + id, tabId: n % 10000,
    observedAt: new Date(1630000000000 + n).toISOString(), phase: 'completed', captureMode: 'live',
    source: 'page_fetch', requestedModel: 'model-' + id, resolvedModelSlug: 'model-' + id };
}

// Each property is marked with the commit that fixed the bug it guards; it fails on that commit's parent.
// M01 d846dd0
it('M01 plural record endpoints recover arbitrary percent-encoded conversation IDs', async () => {
  const { classifyEndpoint } = await import('../../src/core/endpoints');
  for (const { id, n } of samples()) {
    const raw = id + [' 字', '+', '%', 'é'][n % 4];
    expect(classifyEndpoint('/backend-api/conversations/' + encodeURIComponent(raw) + '?num_turns=' + n))
      .toEqual({ kind: 'conversation_record', conversationId: raw });
  }
});

// M02 d846dd0
it('M02 flat records link selected assistant labels to their own parent route evidence', async () => {
  const { parseConversationRecord } = await import('../../src/core/response-parser');
  for (const { id, i } of samples()) {
    const user = { id, author: { role: 'user' }, metadata: { resolved_model_slug: 'route-' + id } };
    const assistant = { id: 'a' + id, parent_id: { id }, author: { role: 'assistant' }, metadata: { model_slug: id } };
    const messages = i % 2 ? [user, assistant] : [assistant, user];
    expect(parseConversationRecord({ current_node: { id: assistant.id }, messages })[0])
      .toMatchObject({ resolvedModelSlug: 'route-' + id, responseModelSlug: id });
  }
});

// M03 d846dd0
it('M03 an explicit route and a distinct assistant label always expose a conflict', async () => {
  const { assessRoute } = await import('../../src/core/assessment');
  const { EMPTY_ROUTE_FIELDS } = await import('../../src/core/types');
  for (const { id } of samples()) {
    expect(assessRoute({ ...EMPTY_ROUTE_FIELDS, requestedModel: id, resolvedModelSlug: id, responseModelSlug: 'other-' + id }))
      .toMatchObject({ verdict: 'conflict', routeModel: null });
  }
});

// M04 edc91bc
it('M04 exported project conversation URLs omit both private path IDs and queries', async () => {
  const { sanitizeTurn } = await import('../../src/core/privacy');
  const { createTurn } = await import('../../src/core/turns');
  for (const { id, n } of samples()) {
    const pageUrl = 'http://127.0.0.1/g/p-' + id + '/c/c-' + id + '?private=' + n;
    const out = sanitizeTurn(createTurn({ ...observation(id, n), pageUrl }));
    expect(out.pageUrl).toBe('http://127.0.0.1/g/[redacted]/c/[redacted]');
  }
});

// M05 1d722bf
it('M05 v1 metadata inherits the assistant role across content spans and channels', async () => {
  const { parseSseResponse } = await import('../../src/core/response-parser');
  const event = (value: unknown) => 'event: delta\ndata: ' + JSON.stringify(value) + '\n\n';
  for (const { id, n } of samples()) {
    const channel = n % 31;
    const raw = 'event: delta_encoding\ndata: "v1"\n\n' +
      event({ c: channel, p: '', o: 'add', v: { message: { author: { role: 'assistant' }, metadata: {} } } }) +
      event({ p: '/message/content/parts/0', o: 'append', v: id }) + event({ v: id }).repeat(n % 17) +
      event({ p: '/message/metadata/model_slug', o: 'replace', v: id });
    expect(parseSseResponse(raw).responseModelSlug).toBe(id);
  }
});

// M06 4e2d010
it('M06 equal correlation IDs on distinct tabs always yield distinct turns', async () => {
  const { createTurn, upsertTurn } = await import('../../src/core/turns');
  for (const { id, n } of samples()) {
    const first = observation(id, n);
    expect(upsertTurn([createTurn(first)], { ...first, tabId: first.tabId! + 1 })).toHaveLength(2);
  }
});

// M07 4e2d010
it('M07 stale evidence cannot displace completed newer evidence or its timestamp', async () => {
  const { createTurn, mergeTurn } = await import('../../src/core/turns');
  for (const { id, n } of samples()) {
    const fresh = observation(id, n);
    const stale = { ...fresh, resolvedModelSlug: 'old-' + id, observedAt: new Date(Date.parse(fresh.observedAt) - 1 - n % 90000).toISOString() };
    expect(mergeTurn(createTurn(fresh), stale)).toMatchObject({ routeModel: fresh.resolvedModelSlug, observedAt: fresh.observedAt });
  }
});

// M08 4e2d010
it('M08 missing current nodes cannot resurrect a model from a different branch', async () => {
  const { parseResponseText } = await import('../../src/core/response-parser');
  for (const { id, i } of samples()) {
    const node = { id, author: { role: 'assistant' }, metadata: { model_slug: id } };
    const history = i % 2 ? { messages: [node] } : { mapping: { [id]: { message: node } } };
    expect(parseResponseText(JSON.stringify({ ...history, current_node: 'missing-' + id }))).toEqual([]);
  }
});

// M09 4e2d010
it('M09 payload-shaped route keys inside message bodies never replace genuine route fields', async () => {
  const { parseSseResponse } = await import('../../src/core/response-parser');
  for (const { id, n } of samples()) {
    const payload = { resolved_model_slug: id, [['content', 'arguments', 'output', 'input'][n % 4]!]: { resolved_model_slug: 'body-' + id } };
    expect(parseSseResponse('data: ' + JSON.stringify(payload) + '\n\n').resolvedModelSlug).toBe(id);
  }
});

// M10 4e2d010
it('M10 exported legacy compound capture IDs never include their embedded request ID', async () => {
  const { sanitizeTurn } = await import('../../src/core/privacy');
  const { createTurn } = await import('../../src/core/turns');
  for (const { id, n } of samples()) {
    const turn = createTurn({ ...observation(id, n), captureId: id + ':req-' + id });
    expect(JSON.stringify(sanitizeTurn(turn))).not.toContain('req-' + id);
  }
});

// M11 4e2d010
it('M11 malformed percent escapes in record URLs classify as other', async () => {
  const { classifyEndpoint } = await import('../../src/core/endpoints');
  for (const { id, i } of samples()) {
    const bad = ['%', '%Q0', '%F0%80', '%FF'][i % 4];
    expect(classifyEndpoint('/backend-api/conversation/' + id + bad)).toEqual({ kind: 'other', conversationId: null });
  }
});

// M12 6bca957
it('M12 any cursor, offset, before or after excludes a history page from initial capture', async () => {
  const { classifyEndpoint } = await import('../../src/core/endpoints');
  for (const { id, i } of samples()) {
    const path = '/backend-api/conversation/' + id;
    const query = ['before', 'after', 'offset', 'cursor'][i % 4] + '=' + encodeURIComponent(id);
    expect(classifyEndpoint(path).kind).toBe('conversation_record');
    expect(classifyEndpoint(path + '?' + query).kind).toBe('other');
  }
});

// M13 dde7a10
it('M13 a local draft preserves the original capture for all three response ordering cases', async () => {
  const { CaptureContextTracker } = await import('../../src/core/capture-context');
  for (const { id, i } of samples()) {
    const root = 'http://127.0.0.1/';
    const tracker = new CaptureContextTracker(root);
    const started = tracker.startLive();
    if (i % 3 === 0) tracker.observeLive(started.id, id);
    expect(tracker.navigate(root + 'c/local-chatgpt%3A' + id).id).toBe(started.id);
    if (i % 3 === 1) tracker.observeLive(started.id, id);
    tracker.navigate(root + 'c/' + id);
    if (i % 3 === 2) tracker.observeLive(started.id, id);
    expect(tracker.snapshot()).toMatchObject({ id: started.id, reloadEligible: false });
  }
});

// M14 05d8d5a
it('M14 standard auto-thinking routes at versions above 5.6 preserve the selected route', async () => {
  const { assessRoute } = await import('../../src/core/assessment');
  const { EMPTY_ROUTE_FIELDS } = await import('../../src/core/types');
  for (const { n, i } of samples()) {
    const model = i % 2 ? 'gpt-5-' + (n % 90 + 7) + '-auto-thinking' : 'gpt-' + (n % 90 + 6) + '-auto-thinking';
    expect(assessRoute({ ...EMPTY_ROUTE_FIELDS, requestedModel: 'gpt-pro', serverModelSlug: model }))
      .toMatchObject({ verdict: 'auto_reasoning', routeModel: model });
  }
});

// M15 dc64ae3
it('M15 temporary host access and an unreachable bridge always allow a refresh', async () => {
  const { classifyPageConnection } = await import('../../src/core/page-scope');
  const probe = { hostAccess: false, bridgeReachable: false };
  for (const { id, n } of samples()) {
    const origin = 'http://127.0.0.1:' + (2000 + n % 40000);
    const tab = { url: origin + '/c/' + id, status: 'complete' };
    expect(classifyPageConnection(tab, new Set([origin]), probe)).toBe('needs_refresh');
  }
});

// M16 11a6ed1
it('M16 completed Work suffixes retain their route evidence in both capture modes', async () => {
  const { createTurn } = await import('../../src/core/turns');
  for (const { id, n, i } of samples()) {
    const model = id + '-wm';
    const obs = { ...observation(id, n), resolvedModelSlug: model };
    if (i % 2) { obs.source = 'conversation_record'; obs.captureMode = 'reload'; }
    // #11: a Work suffix alone must not suppress a different resolved model.
    expect(createTurn(obs)).toMatchObject({ verdict: 'mismatch', routeModel: model, routeModelSources: ['resolved_model_slug'] });
    expect(createTurn({ ...obs, requestedModel: model })).toMatchObject({ verdict: 'work_unverifiable', routeModel: model });
    expect(createTurn({ ...obs, requestedModel: model, resolvedModelSlug: null, responseModelSlug: model }))
      .toMatchObject({ verdict: 'work_unverifiable', routeModel: model });
  }
});

// M17 11a6ed1
// The limited-sample rule M17 protected was retired on 2026-12-03: a missing resolved field
// alone must never produce a verdict; a label-only turn stays inconclusive.
it('M17 completed network labels without a resolved field stay inconclusive, never a downgrade', async () => {
  const { createTurn } = await import('../../src/core/turns');
  for (const { id, n, i } of samples()) {
    const model = 'model-' + id;
    const obs = { ...observation(id, n), resolvedModelSlug: null, responseModelSlug: model };
    if (i % 2) { obs.source = 'conversation_record'; obs.captureMode = 'reload'; }
    expect(createTurn(obs).verdict).toBe('unknown');
  }
});

// M61 d846dd0
it('M61 default model metadata cannot change any route assessment field or reason', async () => {
  const { assessRoute } = await import('../../src/core/assessment');
  const { EMPTY_ROUTE_FIELDS } = await import('../../src/core/types');
  for (const { id, i } of samples()) {
    const common = { ...EMPTY_ROUTE_FIELDS, requestedModel: id, resolvedModelSlug: i % 2 ? id : null };
    expect(assessRoute({ ...common, defaultModelSlug: 'default-' + id })).toEqual(assessRoute(common));
  }
});

// M62 d846dd0
it('M62 a sole assistant or DOM model label supplies the fallback route with its exact source', async () => {
  const { assessRoute } = await import('../../src/core/assessment');
  const { EMPTY_ROUTE_FIELDS } = await import('../../src/core/types');
  for (const { id, i } of samples()) {
    const field = i % 2 ? 'responseModelSlug' : 'domModelSlug';
    const source = i % 2 ? 'assistant.metadata.model_slug' : 'assistant[data-message-model-slug]';
    expect(assessRoute({ ...EMPTY_ROUTE_FIELDS, requestedModel: id, [field]: id })).toMatchObject({
      verdict: 'unknown', routeModel: id, routeModelSources: [source]
    });
  }
});

// M63 d846dd0
it('M63 legacy plural endpoint URLs infer reload mode during storage migration', async () => {
  const { migrateStoredTurn } = await import('../../src/core/migration');
  for (const { id, n } of samples()) {
    const old: Partial<RouteObservation> = { ...observation(id, n), pageUrl: 'http://127.0.0.1/backend-api/conversations/' + id };
    delete old.captureMode;
    expect(migrateStoredTurn(old)?.captureMode).toBe('reload');
  }
});

// M64 d846dd0
it('M64 plural endpoint path IDs are redacted on intake and when exporting legacy records', async () => {
  const { normalizeObservation } = await import('../../src/core/observation');
  const { createTurn } = await import('../../src/core/turns');
  const { sanitizeTurn } = await import('../../src/core/privacy');
  for (const { id, n } of samples()) {
    const pageUrl = 'http://127.0.0.1/backend-api/conversations/' + id + '?token=x';
    const obs = { ...observation(id, n), pageUrl };
    const safe = 'http://127.0.0.1/backend-api/conversations/[redacted]';
    expect(normalizeObservation(obs)?.pageUrl).toBe(safe);
    expect(sanitizeTurn(createTurn(obs)).pageUrl).toBe(safe);
  }
});

// M65 ec5827c
it('M65 a tab without a matching turn never displays history from a different tab', async () => {
  const { latestForTab } = await import('../../src/ui/shared/client');
  const { createTurn } = await import('../../src/core/turns');
  const { DEFAULT_SETTINGS } = await import('../../src/core/types');
  for (const { id, n } of samples()) {
    const obs = observation(id, n);
    const state = { settings: DEFAULT_SETTINGS, turns: [createTurn(obs)], powReadings: [],
      parserHealth: { lastSuccessAt: null, lastFailureAt: null, consecutiveFailures: 0 } };
    expect(latestForTab(state, obs.tabId! + 1, 'live')).toBeNull();
  }
});

// M66 95cecf3
it('M66 the original standard 5.5 and 5.6 auto routes survive case and whitespace normalization', async () => {
  const { assessRoute } = await import('../../src/core/assessment');
  const { EMPTY_ROUTE_FIELDS } = await import('../../src/core/types');
  for (const { i, n } of samples()) {
    const model = i % 2 ? 'gpt-5-5-auto-thinking' : 'gpt-5-6-auto-thinking';
    const raw = ' '.repeat(n % 8) + (n % 3 ? model.toUpperCase() : model) + ' '.repeat(n % 5);
    expect(assessRoute({ ...EMPTY_ROUTE_FIELDS, serverModelSlug: raw, requestedModel: 'other' })).toMatchObject({
      verdict: 'auto_reasoning', routeModel: model
    });
  }
});
