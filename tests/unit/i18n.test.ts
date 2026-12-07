import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createTurn } from '../../src/core/turns';
import { assessmentReasons, captureModeLabel, turnResultLabel } from '../../src/ui/shared/client';
import { t, TRANSLATION_KEYS } from '../../src/ui/shared/i18n';

const mismatch = createTurn({
  captureId: 'language-mismatch',
  source: 'page_fetch',
  captureMode: 'live',
  phase: 'completed',
  observedAt: '2026-08-11T01:00:00.000Z',
  requestedModel: 'gpt-5-6-pro',
  resolvedModelSlug: 'gpt-5-5-mini'
});

describe('UI translations', () => {
  it('renders auto reasoning as its own bilingual status and reason', () => {
    for (const model of ['gpt-5-6-auto-thinking', 'gpt-5-5-auto-thinking']) {
      const automatic = createTurn({
        captureId: model, source: 'page_fetch', captureMode: 'live', phase: 'completed',
        observedAt: '2026-09-12T00:00:00Z', requestedModel: 'gpt-5-6', resolvedModelSlug: model,
        responseModelSlug: 'gpt-5-6-thinking'
      });
      expect(turnResultLabel(automatic, 'zh')).toBe('自动推理');
      expect(turnResultLabel(automatic, 'en')).toBe('Auto reasoning');
      expect(assessmentReasons(automatic, 'zh').join('\n')).toContain(`响应路由为 ${model}，标记为自动推理`);
      const english = assessmentReasons(automatic, 'en').join('\n');
      expect(english).toContain('labeled as auto reasoning');
      expect(english).not.toContain('no matching requested model');
      expect(english).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });
  it('explains auto requests without claiming that the response route itself is auto-thinking', () => {
    const automatic = createTurn({
      captureId: 'free-auto', source: 'page_fetch', captureMode: 'live', phase: 'completed',
      observedAt: '2026-09-27T00:00:00Z', requestedModel: 'auto', serverModelSlug: 'gpt-5-6-t-mini'
    });
    expect(turnResultLabel(automatic, 'zh')).toBe('自动推理');
    expect(assessmentReasons(automatic, 'zh')).toContain('请求模型为 auto；已取得响应路由，标记为自动推理');
    expect(assessmentReasons(automatic, 'en').join(' ')).toContain('requested model is auto');
  });
  it('renders the same route result in Chinese and English without changing the underlying verdict', () => {
    expect(mismatch.verdict).toBe('mismatch');
    expect(turnResultLabel(mismatch, 'zh')).toBe('检测到改派');
    expect(turnResultLabel(mismatch, 'en')).toBe('Rerouted');
    expect(captureModeLabel('reload', 'zh')).toBe('会话重载');
    expect(captureModeLabel('reload', 'en')).toBe('Reload session');
  });

  it('reports a matching server_ste route without resolved_model_slug as no reroute field, with the budget caveat', () => {
    const matched = createTurn({
      captureId: 'matched', source: 'page_fetch', captureMode: 'live', phase: 'completed',
      observedAt: '2026-12-03T00:00:00.000Z', requestedModel: 'gpt-6-pro',
      serverModelSlug: 'gpt-6-pro', responseModelSlug: 'gpt-6-pro'
    });
    expect(matched.verdict).toBe('normal');
    expect(turnResultLabel(matched, 'zh')).toBe('未发现改派字段');
    expect(turnResultLabel(matched, 'en')).toBe('No reroute field');
    expect(assessmentReasons(matched, 'zh').join('\n')).toContain('实时流没有改派字段');
    // A match decided by resolved_model_slug keeps the server-match wording.
    const resolved = createTurn({ captureId: 'resolved', source: 'page_fetch', captureMode: 'live', phase: 'completed',
      observedAt: '2026-12-03T00:00:00.000Z', requestedModel: 'gpt-5-6-pro', resolvedModelSlug: 'gpt-5-6-pro' });
    expect(turnResultLabel(resolved, 'zh')).toBe('服务器报告一致');
    expect(assessmentReasons(matched, 'zh').join('\n')).toContain('不证明推理预算未变');
    expect(assessmentReasons(matched, 'en').join('\n')).toContain('does not prove the reasoning budget');
    expect(JSON.stringify(assessmentReasons(matched, 'zh'))).not.toMatch(/80%|降级/);
  });

  it('separates waiting for the server report from a finished turn that never got one', () => {
    const common = { captureId: 'label', observedAt: '2026-12-03T00:00:00.000Z', responseModelSlug: 'gpt-6-pro' };
    const labelOnly = { ...common, source: 'page_fetch' as const, captureMode: 'live' as const, requestedModel: 'gpt-6-pro' };
    expect(turnResultLabel(createTurn({ ...labelOnly, phase: 'responding' }), 'zh')).toBe('等待服务器报告');
    expect(turnResultLabel(createTurn({ ...labelOnly, phase: 'completed' }), 'zh')).toBe('未取得服务器报告');
    expect(turnResultLabel(createTurn({ ...common, source: 'conversation_record', captureMode: 'reload',
      phase: 'completed' }), 'zh')).toBe('未保存改派字段');
  });

  it('renders the Work-mode inconclusive status and reason in both languages', () => {
    const work = createTurn({ captureId: 'work', source: 'conversation_record', captureMode: 'reload',
      phase: 'completed', observedAt: '2026-09-25T00:00:00Z', responseModelSlug: 'gpt-6-astra-wm' });
    expect(turnResultLabel(work, 'zh')).toBe('无法判断');
    expect(turnResultLabel(work, 'en')).toBe('Cannot determine');
    expect(assessmentReasons(work, 'zh').join('\n')).toContain('Codex');
    expect(assessmentReasons(work, 'en').join('\n')).toContain('Codex');
  });

  it('localizes reconstructed evidence reasons while preserving exact model fields', () => {
    const chinese = assessmentReasons(mismatch, 'zh').join('\n');
    const english = assessmentReasons(mismatch, 'en').join('\n');
    expect(chinese).toContain('请求模型：gpt-5-6-pro');
    expect(chinese).toContain('服务器报告的模型与请求模型不同');
    expect(english).toContain('Requested model: gpt-5-6-pro');
    expect(english).toContain('The model the server reported differs from the requested model');
    expect(english).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it('substitutes values and keeps attribution identical in both languages', () => {
    expect(t('zh', 'footer.records', { count: 3 })).toBe('3 条记录');
    expect(t('en', 'footer.records', { count: 3 })).toBe('3 RECORDS');
    expect(t('zh', 'app.author')).toBe('Created by @liuqi');
    expect(t('en', 'app.author')).toBe('Created by @liuqi');
  });

  it('keeps English overlay status and guidance copy compact', () => {
    const statusKeys = [
      'result.waitingNext',
      'result.waitingReload',
      'result.capturing',
      'result.normal',
      'result.noRerouteField',
      'result.autoReasoning',
      'result.mismatchDetected',
      'result.actualRouteConflict',
      'result.routeRead',
      'result.awaitingServer',
      'result.serverMissing',
      'result.reloadLabelOnly',
      'result.routeMissing'
    ] as const;
    const labels = statusKeys.map((key) => t('en', key));
    expect(labels).toEqual([
      'Awaiting answer',
      'Awaiting reload',
      'Capturing',
      'Server matches',
      'No reroute field',
      'Auto reasoning',
      'Rerouted',
      'Route conflict',
      'Route captured',
      'Awaiting server',
      'No server report',
      'Field not saved',
      'Route missing'
    ]);
    expect(Math.max(...labels.map((label) => label.length))).toBeLessThanOrEqual(18);
    expect(t('en', 'overlay.liveHint')).toBe('Send a message to capture its route.');
    expect(t('en', 'overlay.reloadHint')).toBe('Uses the saved reroute field; else a live reroute.');
    expect(t('en', 'pow.inline')).toBe('POW');
  });

  it('defines every translation key referenced by extension HTML', () => {
    const known = new Set<string>(TRANSLATION_KEYS);
    for (const page of ['popup', 'dashboard', 'options', 'onboarding']) {
      const html = readFileSync(new URL(`../../src/ui/${page}/index.html`, import.meta.url), 'utf8');
      const keys = [...html.matchAll(/data-i18n(?:-aria-label|-title)?="([^"]+)"/g)]
        .flatMap((match) => match[1] ? [match[1]] : []);
      expect(keys.length).toBeGreaterThan(0);
      expect(keys.filter((key) => !known.has(key))).toEqual([]);
      if (page === 'dashboard') {
        expect(html).toContain('id="dashboard-version"');
        expect(html).toContain('href="https://rinotice.liu-qi.cn/"');
        expect(html).toContain('https://github.com/Liu-Bot24/chatgpt-route-inspector');
        expect(html).not.toContain('Created by @liuqi');
      } else {
        expect(html).toContain('Created by @liuqi');
        expect(html).toContain('https://blog.liu-qi.cn/tools/');
      }
    }
  });
});
