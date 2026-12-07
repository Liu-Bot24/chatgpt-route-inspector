import { describe, expect, it } from 'vitest';
import { assessRoute } from '../../src/core/assessment';
import { EMPTY_ROUTE_FIELDS } from '../../src/core/types';

describe('assessRoute', () => {
  it.each(['image_generation', 'deep_research'] as const)('keeps the original route evidence rules for %s', (taskKind) => {
    const models = [null, 'gpt-5-6-thinking', 'gpt-5-4-auto-thinking', 'gpt-5-6-auto-thinking'];
    for (const resolvedModelSlug of models) for (const serverModelSlug of models)
      for (const responseModelSlug of models) for (const domModelSlug of models) {
        const fields = { ...EMPTY_ROUTE_FIELDS, requestedModel: 'gpt-6-pro',
          resolvedModelSlug, serverModelSlug, responseModelSlug, domModelSlug };
        const ordinary = assessRoute(fields);
        const task = assessRoute({ ...fields, taskKind });
        expect(task).toMatchObject({ verdict: taskKind, routeModel: ordinary.routeModel,
          routeModelSources: ordinary.routeModelSources, modelLabel: ordinary.modelLabel,
          modelLabelSources: ordinary.modelLabelSources, modelLabelConflict: ordinary.modelLabelConflict });
      }
  });
  it.each(['gpt-5-5-auto-thinking', 'gpt-5-6-auto-thinking', 'gpt-5-10-auto-thinking', 'gpt-6-auto-thinking', 'gpt-6-0-auto-thinking', 'gpt-6-1-auto-thinking', 'gpt-10-auto-thinking'])('classifies %s separately from normal and conflict', (model) => {
    const result = assessRoute({
      ...EMPTY_ROUTE_FIELDS,
      requestedModel: 'gpt-5-6',
      resolvedModelSlug: model,
      serverModelSlug: model,
      responseModelSlug: 'gpt-5-6-thinking'
    });
    expect(result).toMatchObject({
      verdict: 'auto_reasoning', routeModel: model,
      routeModelSources: ['resolved_model_slug', 'server_ste_metadata.model_slug'],
      modelLabel: 'gpt-5-6-thinking'
    });
  });

  it.each(['resolvedModelSlug', 'serverModelSlug', 'responseModelSlug', 'domModelSlug'] as const)(
    'recognizes GPT-6 auto-thinking in %s when it supplies the response route', (field) => {
      expect(assessRoute({ ...EMPTY_ROUTE_FIELDS, [field]: ' GPT-6-AUTO-THINKING ' })).toMatchObject({
        verdict: 'auto_reasoning', routeModel: 'gpt-6-auto-thinking'
      });
    }
  );

  it.each(['gpt-5-6-t-mini', 'gpt-5-6', 'gpt-5-4-auto-thinking'])(
    'classifies an auto request routed to %s as auto reasoning while retaining the route', (model) => {
      expect(assessRoute({ ...EMPTY_ROUTE_FIELDS, requestedModel: ' AUTO ', serverModelSlug: model,
        responseModelSlug: model })).toMatchObject({
        verdict: 'auto_reasoning', routeModel: model,
        routeModelSources: ['server_ste_metadata.model_slug']
      });
    }
  );

  it('does not infer auto reasoning from a default model or an unused label', () => {
    expect(assessRoute({ ...EMPTY_ROUTE_FIELDS, defaultModelSlug: 'auto' }).verdict).toBe('unknown');
    expect(assessRoute({
      ...EMPTY_ROUTE_FIELDS, requestedModel: 'gpt-5-6', resolvedModelSlug: 'gpt-5-6', responseModelSlug: 'gpt-5-6-auto-thinking'
    }).verdict).toBe('conflict');
  });

  it('keeps missing and contradictory response evidence visible for auto requests', () => {
    expect(assessRoute({ ...EMPTY_ROUTE_FIELDS, requestedModel: 'auto' }).verdict).toBe('unknown');
    expect(assessRoute({ ...EMPTY_ROUTE_FIELDS, requestedModel: 'auto',
      resolvedModelSlug: 'gpt-5-6-pro', serverModelSlug: 'gpt-5-6-t-mini' }).verdict).toBe('auto_reasoning');
    expect(assessRoute({ ...EMPTY_ROUTE_FIELDS, requestedModel: 'auto',
      serverModelSlug: 'gpt-5-6-t-mini', responseModelSlug: 'gpt-5-6-pro' }).verdict).toBe('conflict');
  });

  it.each(['gpt-5-6-thinking', 'gpt-5-4-auto-thinking', 'gpt-6-auto-thinking'])('lets resolved_model_slug decide when server_ste_metadata says %s', (other) => {
    const result = assessRoute({
      ...EMPTY_ROUTE_FIELDS, resolvedModelSlug: 'gpt-5-6-auto-thinking', serverModelSlug: other
    });
    expect(result).toMatchObject({
      verdict: 'auto_reasoning', routeModel: 'gpt-5-6-auto-thinking',
      routeModelSources: ['resolved_model_slug']
    });
    expect(result.reasons.join('\n')).toContain(`server_ste_metadata.model_slug：${other}`);
    expect(result.reasons.join('\n')).toContain('以 resolved_model_slug 为准');
  });

  it.each(['gpt-4-9-auto-thinking', 'gpt-5-auto-thinking', 'gpt-5-4-auto-thinking', 'gpt-5-6-mini-auto-thinking', 'gpt-5-5-mini-auto-thinking', 'gpt-6-mini-auto-thinking', 'gpt-6-auto-thinking-mini', 'gpt-6-auto-thinking-extra', 'gpt-5-6-auto', 'gpt-5-6-auto-thinking-extra'])(
    'does not exempt %s from the existing request comparison, even when the label keeps the request', (model) => {
      const fields = { ...EMPTY_ROUTE_FIELDS, requestedModel: 'gpt-5-6-pro', resolvedModelSlug: model, serverModelSlug: model };
      expect(assessRoute(fields).verdict).toBe('mismatch');
      expect(assessRoute({ ...fields, responseModelSlug: 'gpt-5-6-pro' }).verdict).toBe('mismatch');
    }
  );

  it('reports a mismatch when every explicit response route field resolves to mini', () => {
    const result = assessRoute({
      ...EMPTY_ROUTE_FIELDS,
      requestedModel: 'gpt-5-6-pro',
      resolvedModelSlug: 'gpt-5-5-mini',
      serverModelSlug: 'gpt-5-5-mini'
    });
    expect(result).toMatchObject({
      verdict: 'mismatch',
      routeModel: 'gpt-5-5-mini',
      routeModelSources: ['resolved_model_slug', 'server_ste_metadata.model_slug']
    });
  });

  it('reports normal when requested and response route models agree', () => {
    const result = assessRoute({
      ...EMPTY_ROUTE_FIELDS,
      requestedModel: 'GPT-5-6-PRO ',
      resolvedModelSlug: 'gpt-5-6-pro'
    });
    expect(result).toMatchObject({
      verdict: 'normal',
      routeModel: 'gpt-5-6-pro',
      routeModelSources: ['resolved_model_slug']
    });
  });

  it('follows resolved_model_slug and lists a disagreeing server_ste_metadata value', () => {
    const result = assessRoute({
      ...EMPTY_ROUTE_FIELDS,
      requestedModel: 'gpt-5-6-pro',
      resolvedModelSlug: 'gpt-5-6-pro',
      serverModelSlug: 'gpt-5-5-mini'
    });
    expect(result).toMatchObject({ verdict: 'normal', routeModel: 'gpt-5-6-pro', routeModelSources: ['resolved_model_slug'] });
    expect(result.reasons.join('\n')).toContain('server_ste_metadata.model_slug 与 resolved_model_slug 不同');
  });

  it('reports rerouting when resolved_model_slug names mini while server_ste_metadata and the label keep Pro', () => {
    // Shape of the 2026-12-06 live capture: request, label and server_ste said gpt-6-pro.
    const result = assessRoute({
      ...EMPTY_ROUTE_FIELDS,
      requestedModel: 'gpt-6-pro',
      resolvedModelSlug: 'gpt-6-mini',
      serverModelSlug: 'gpt-6-pro',
      responseModelSlug: 'gpt-6-pro'
    });
    expect(result).toMatchObject({ verdict: 'mismatch', routeModel: 'gpt-6-mini', routeModelSources: ['resolved_model_slug'] });
  });

  it('ignores default_model_slug completely', () => {
    const result = assessRoute({
      ...EMPTY_ROUTE_FIELDS,
      defaultModelSlug: 'gpt-5-6-pro',
      resolvedModelSlug: 'gpt-5-5-mini'
    });
    expect(result).toMatchObject({ verdict: 'unknown', routeModel: 'gpt-5-5-mini' });
    expect(result.reasons.join(' ')).not.toContain('default');
    expect(result.reasons.join(' ')).not.toContain('默认模型');
  });

  it('shows a matching label as the route but never calls a label alone normal', () => {
    const result = assessRoute({
      ...EMPTY_ROUTE_FIELDS,
      requestedModel: 'gpt-5-6-pro',
      responseModelSlug: 'gpt-5-6-pro'
    });
    expect(result).toMatchObject({
      verdict: 'unknown',
      routeModel: 'gpt-5-6-pro',
      routeModelSources: ['assistant.metadata.model_slug'],
      modelLabel: 'gpt-5-6-pro',
      modelLabelSources: ['assistant.metadata.model_slug']
    });
  });

  it('reports a mismatch when the requested model differs from the label fallback', () => {
    const result = assessRoute({
      ...EMPTY_ROUTE_FIELDS,
      requestedModel: 'gpt-5-6-pro',
      responseModelSlug: 'gpt-5-5-mini'
    });
    expect(result).toMatchObject({
      verdict: 'mismatch',
      routeModel: 'gpt-5-5-mini',
      routeModelSources: ['assistant.metadata.model_slug']
    });
  });

  it('uses a reload assistant label as the response route fallback', () => {
    const result = assessRoute({ ...EMPTY_ROUTE_FIELDS, responseModelSlug: 'gpt-5-5-mini' });
    expect(result).toMatchObject({
      verdict: 'unknown',
      routeModel: 'gpt-5-5-mini',
      routeModelSources: ['assistant.metadata.model_slug'],
      modelLabel: 'gpt-5-5-mini',
      modelLabelSources: ['assistant.metadata.model_slug']
    });
  });

  it('uses the rendered assistant model as the response route fallback after reload', () => {
    const result = assessRoute({ ...EMPTY_ROUTE_FIELDS, domModelSlug: 'gpt-5-6-pro' });
    expect(result).toMatchObject({
      verdict: 'unknown',
      routeModel: 'gpt-5-6-pro',
      routeModelSources: ['assistant[data-message-model-slug]'],
      modelLabel: 'gpt-5-6-pro',
      modelLabelSources: ['assistant[data-message-model-slug]']
    });
  });

  it('reports a label inconsistency without calling it a route conflict', () => {
    const result = assessRoute({
      ...EMPTY_ROUTE_FIELDS,
      responseModelSlug: 'gpt-5-6-pro',
      domModelSlug: 'gpt-5-5-mini'
    });
    expect(result).toMatchObject({
      verdict: 'unknown',
      routeModel: null,
      routeModelSources: [],
      modelLabel: null,
      modelLabelConflict: true,
      modelLabelSources: ['assistant.metadata.model_slug', 'assistant[data-message-model-slug]']
    });
  });

  it('reports rerouting when the server route differs from a label that still shows the request', () => {
    // 2026-09 community samples: label kept the requested Thinking model, STE reported mini.
    const result = assessRoute({
      ...EMPTY_ROUTE_FIELDS,
      requestedModel: 'gpt-5-6-pro',
      responseModelSlug: 'gpt-5-6-pro',
      resolvedModelSlug: 'gpt-5-5-instant',
      serverModelSlug: 'gpt-5-5-instant'
    });
    expect(result).toMatchObject({
      verdict: 'mismatch',
      routeModel: 'gpt-5-5-instant',
      routeModelSources: ['resolved_model_slug', 'server_ste_metadata.model_slug'],
      modelLabel: 'gpt-5-6-pro',
      modelLabelConflict: false
    });
  });

  it('reports a route-field conflict when the route matches the request but the label differs', () => {
    const result = assessRoute({
      ...EMPTY_ROUTE_FIELDS,
      requestedModel: 'gpt-5-6-pro',
      responseModelSlug: 'gpt-5-5-instant',
      serverModelSlug: 'gpt-5-6-pro'
    });
    expect(result).toMatchObject({
      verdict: 'conflict',
      routeModel: null,
      routeModelSources: ['server_ste_metadata.model_slug', 'assistant.metadata.model_slug']
    });
  });

  it('reports a route-field conflict even when the request matches the explicit route', () => {
    const result = assessRoute({
      ...EMPTY_ROUTE_FIELDS,
      requestedModel: 'gpt-5-5-mini',
      responseModelSlug: 'gpt-5-6-pro',
      resolvedModelSlug: 'gpt-5-5-mini'
    });
    expect(result).toMatchObject({
      verdict: 'conflict',
      routeModel: null,
      routeModelSources: ['resolved_model_slug', 'assistant.metadata.model_slug'],
      modelLabel: 'gpt-5-6-pro'
    });
  });

  it('stays unknown when no response route model exists', () => {
    expect(assessRoute({ ...EMPTY_ROUTE_FIELDS, requestedModel: 'gpt-5-6-pro' })).toMatchObject({
      verdict: 'unknown', routeModel: null, routeModelSources: []
    });
  });
});
