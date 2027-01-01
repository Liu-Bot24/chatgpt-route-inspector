import { buildMarkdownReport, sanitizedExport } from '../../core/privacy';
import { isStaleState } from '../../core/state';
import type { CaptureMode, InspectorState, RouteTurn, RouteVerdict, UiLanguage } from '../../core/types';
import {
  captureModeLabel,
  escapeHtml,
  formatDuration,
  formatTime,
  getState,
  modelLabel,
  recordedModelLabel,
  requestedModelLabel,
  recordRouteSourcesLabel,
  routeSourcesLabel,
  send,
  subscribe,
  displayedRouteModel,
  displayedVerdict,
  linkedLiveResult,
  turnResultLabel,
  turnTone
} from '../shared/client';
import { applyStaticTranslations, bindLanguageSwitch, t, type TranslationKey } from '../shared/i18n';
import { redactInventoryIds, type FieldInventorySnapshot } from '../../core/field-inventory';
import { applyTheme, bindThemeToggle } from '../shared/theme';

let state: InspectorState;
let filter: RouteVerdict | 'all' = 'all';
let modeFilter: CaptureMode | 'all' = 'all';
let selectedId: string | null = null;
// The all-fields section survives re-renders: which record is open, its filter and loaded inventories.
let openRawId: string | null = null;
let rawFilter = '';
const rawCache = new Map<string, FieldInventorySnapshot | null>();

function rawFieldsBody(turn: RouteTurn, language: UiLanguage): string {
  if (!rawCache.has(turn.captureId)) return `<p class="raw-note">${escapeHtml(t(language, 'detail.rawFieldsLoading'))}</p>`;
  const snapshot = rawCache.get(turn.captureId);
  if (!snapshot) return `<p class="raw-note">${escapeHtml(t(language, 'detail.rawFieldsMissing'))}</p>`;
  const needle = rawFilter.trim().toLowerCase();
  const rows = Object.entries(snapshot.paths).filter(([path, values]) =>
    !needle || path.toLowerCase().includes(needle) || values.some((value) => String(value).toLowerCase().includes(needle)));
  const dropped = snapshot.droppedPaths || snapshot.droppedValues
    ? `<p class="raw-note">${escapeHtml(t(language, 'detail.rawFieldsDropped', { paths: snapshot.droppedPaths, values: snapshot.droppedValues }))}</p>` : '';
  return `${dropped}<div class="raw-list">${rows.map(([path, values]) =>
    `<div class="raw-row"><code class="raw-path">${escapeHtml(path)}</code><code class="raw-values">${escapeHtml(values.map((value) => JSON.stringify(value)).join('  '))}</code></div>`).join('')}</div>`;
}

function rawFieldsSection(turn: RouteTurn, language: UiLanguage): string {
  if (!turn.rawFieldCount) return '';
  const open = openRawId === turn.captureId;
  return `<details class="raw-fields" data-raw-id="${escapeHtml(turn.captureId)}"${open ? ' open' : ''}><summary>${escapeHtml(t(language, 'detail.rawFields', { count: turn.rawFieldCount }))}</summary>${open
    ? `<input class="raw-filter" type="search" value="${escapeHtml(rawFilter)}" placeholder="${escapeHtml(t(language, 'detail.rawFieldsFilter'))}" aria-label="${escapeHtml(t(language, 'detail.rawFieldsFilter'))}"><div class="raw-body">${rawFieldsBody(turn, language)}</div>` : ''}</details>`;
}

async function loadRawFields(captureId: string): Promise<void> {
  if (rawCache.has(captureId)) return;
  const response = await send({ type: 'route:raw-fields', captureIds: [captureId] });
  rawCache.set(captureId, response.ok ? response.rawFields?.[captureId] ?? null : null);
}

function bindRawFields(turn: RouteTurn, language: UiLanguage): void {
  const details = document.querySelector<HTMLDetailsElement>('#detail .raw-fields');
  if (!details) return;
  details.addEventListener('toggle', () => {
    // A re-rendered open section fires its own toggle; only a real change acts.
    if (details.open === (openRawId === turn.captureId)) return;
    openRawId = details.open ? turn.captureId : null;
    if (details.open) void loadRawFields(turn.captureId).then(() => renderDetail(turn, language));
    else renderDetail(turn, language);
  });
  const input = details.querySelector<HTMLInputElement>('.raw-filter');
  input?.addEventListener('input', () => {
    rawFilter = input.value;
    const body = details.querySelector<HTMLElement>('.raw-body');
    if (body) body.innerHTML = rawFieldsBody(turn, language);
  });
}

const evidenceFieldHints: Partial<Record<TranslationKey, string>> = {
  'detail.assistantMetadataLabel': 'assistant.metadata.model_slug',
  'detail.renderedAssistantLabel': 'assistant[data-message-model-slug]',
  'detail.resolvedModel': 'resolved_model_slug',
  'detail.serverModel': 'server_ste_metadata.model_slug',
  'detail.requestedExperience': 'metadata.requested_model_experience',
  'detail.deepResearchRemaining': 'limits_progress[feature_name=deep_research].remaining',
  'detail.deepResearchResetAt': 'limits_progress[feature_name=deep_research].reset_after',
  'detail.imageGenRemaining': 'limits_progress[feature_name=image_gen].remaining',
  'detail.imageGenResetAt': 'limits_progress[feature_name=image_gen].reset_after'
};

const versionLabel = document.querySelector<HTMLElement>('#dashboard-version');
if (versionLabel) {
  const version = chrome.runtime.getManifest().version;
  versionLabel.textContent = `v${version}`;
}

function quotaTime(value: string | null | undefined, language: UiLanguage): string {
  if (!value || !Number.isFinite(Date.parse(value))) return t(language, 'quota.notCaptured');
  const formatted = new Intl.DateTimeFormat(language === 'zh' ? 'zh-CN' : 'en-GB', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).format(new Date(value));
  return `${formatted} ${language === 'zh' ? '（北京时间）' : '(UTC+08:00)'}`;
}

function toast(message: string): void {
  const element = document.querySelector<HTMLElement>('#toast');
  if (!element) return;
  element.textContent = message;
  element.classList.add('show');
  window.setTimeout(() => element.classList.remove('show'), 1800);
}

function download(name: string, content: string, type: string): void {
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([content], { type }));
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function selectedTurn(turns: RouteTurn[]): RouteTurn | null {
  return turns.find((turn) => turn.captureId === selectedId) ?? turns[0] ?? null;
}

function renderDetail(turn: RouteTurn | null, language: UiLanguage): void {
  const detail = document.querySelector<HTMLElement>('#detail');
  const tag = document.querySelector<HTMLElement>('#detail-tag');
  if (!detail || !tag) return;
  if (!turn) {
    detail.innerHTML = `<div class="panel-empty">${escapeHtml(t(language, 'dashboard.selectRecord'))}</div>`;
    tag.textContent = t(language, 'result.unknown');
    return;
  }
  const tone = turnTone(turn);
  tag.className = `tag ${tone}`;
  const linked = linkedLiveResult(turn);
  tag.textContent = turnResultLabel(turn, language);
  const items: Array<[TranslationKey, string | number | boolean | null]> = [
    ['detail.captureMode', captureModeLabel(turn.captureMode, language)],
    ['detail.captureStatus', t(language, ({
      requested: 'phase.requested', responding: 'phase.responding', completed: 'phase.completed', failed: 'phase.failed'
    } as const)[turn.phase])],
    ['detail.errorCode', turn.errorCode],
    ...(linked ? [
      ['detail.liveResult', turnResultLabel(turn, language)],
      ['detail.liveCapturedAt', formatTime(linked.startedAt, language)],
      ['detail.liveRequested', linked.requestedModel],
      ['detail.liveRoute', linked.routeModel],
      ['detail.liveRouteSource', linked.routeModelSources.join(' + ')]
    ] as Array<[TranslationKey, string | null]> : []),
    // A linked reload keeps its own record below the live rows, so the two never mix.
    ['detail.requestedModel', turn.requestedModel ?? (linked ? t(language, 'value.reloadNoRequest') : requestedModelLabel(turn, language))],
    ['detail.responseRoute', turn.verdict === 'conflict' ? t(language, 'result.routeConflict') : turn.routeModel],
    ['detail.routeFieldSource', recordRouteSourcesLabel(turn, language)],
    ['detail.resolvedModel', turn.resolvedModelSlug],
    ['detail.serverModel', turn.serverModelSlug],
    ['detail.assistantMetadataLabel', turn.responseModelSlug],
    ['detail.modelLabelSource', turn.responseModelSlug ? 'assistant.metadata.model_slug' : null],
    ['detail.renderedAssistantLabel', turn.domModelSlug],
    ['detail.thinkingEffort', turn.thinkingEffort],
    ['detail.requestedExperience', turn.requestedModelExperience],
    ['detail.fastConvo', turn.fastConvo],
    ['detail.planType', turn.planType],
    ['detail.deepResearchRemaining', turn.deepResearchRemaining ?? t(language, 'quota.notCaptured')],
    ['detail.deepResearchResetAt', quotaTime(turn.deepResearchResetAt, language)],
    ['detail.imageGenRemaining', turn.imageGenRemaining ?? t(language, 'quota.notCaptured')],
    ['detail.imageGenResetAt', quotaTime(turn.imageGenResetAt, language)],
    ['detail.requestId', turn.requestId],
    ['detail.networkId', turn.networkRequestId],
    ['detail.duration', formatDuration(turn.durationMs)],
    ['detail.adapters', turn.sources.join(' + ')]
  ];
  const availableItems = items.filter(([, value]) => value !== null && value !== '');
  if (turn.taskKind === 'deep_research') availableItems.unshift(
    ['field.planningModel', turn.routeModel ?? '—'], ['field.reportModel', turn.researchReportModel ?? '—']
  );
  detail.innerHTML = `<div class="evidence-list">${availableItems.map(([label, value]) => {
    const isAssistantLabel = label === 'detail.assistantMetadataLabel';
    const quotaHint = evidenceFieldHints[label]?.startsWith('limits_progress')
      ? `${evidenceFieldHints[label]}\n${t(language, 'quota.snapshotHint', { time: quotaTime(turn.quotaObservedAt, language) })}` : null;
    const hint = isAssistantLabel ? t(language, 'detail.assistantReferenceHint') : quotaHint ?? evidenceFieldHints[label];
    const name = `<small${hint ? ` title="${escapeHtml(hint)}"` : ''}>${escapeHtml(t(language, label))}</small>`;
    const labelHtml = isAssistantLabel
      ? `<div class="evidence-label">${name}<sup class="evidence-note" tabindex="0" title="${escapeHtml(hint)}" aria-label="${escapeHtml(hint)}">*</sup></div>`
      : name;
    return `<div class="evidence">${labelHtml}<code>${escapeHtml(value)}</code></div>`;
  }).join('')}</div>${rawFieldsSection(turn, language)}`;
  bindRawFields(turn, language);
  if (openRawId === turn.captureId && !rawCache.has(turn.captureId)) {
    void loadRawFields(turn.captureId).then(() => { if (openRawId === turn.captureId) renderDetail(turn, language); });
  }
}

function render(next: InspectorState): void {
  if (isStaleState(state, next)) return;
  state = next;
  const language = state.settings.uiLanguage;
  applyStaticTranslations(language);
  applyTheme(state.settings);
  const total = state.turns.length;
  const live = state.turns.filter((turn) => turn.captureMode === 'live').length;
  const reload = state.turns.filter((turn) => turn.captureMode === 'reload').length;
  const anomaly = state.turns.filter((turn) => displayedVerdict(turn) === 'mismatch' || displayedVerdict(turn) === 'conflict').length;
  document.querySelector<HTMLElement>('#summary')!.innerHTML = `<div class="readout"><small>${escapeHtml(t(language, 'summary.total'))}</small><b>${total}</b></div><div class="readout"><small>${escapeHtml(t(language, 'summary.live'))}</small><b class="signal-text">${live}</b></div><div class="readout"><small>${escapeHtml(t(language, 'summary.reload'))}</small><b class="amber-text">${reload}</b></div><div class="readout"><small>${escapeHtml(t(language, 'summary.anomalies'))}</small><b class="danger-text">${anomaly}</b></div>`;

  const verdictFilters: Array<[RouteVerdict | 'all', TranslationKey]> = [['all', 'filter.allVerdicts'], ['normal', 'filter.normal'], ['auto_reasoning', 'filter.autoReasoning'], ['work_unverifiable', 'filter.workUnverifiable'], ['mismatch', 'filter.mismatch'], ['conflict', 'filter.conflict'], ['unknown', 'filter.unknown']];
  const modeFilters: Array<[CaptureMode | 'all', TranslationKey]> = [['all', 'filter.allModes'], ['live', 'mode.live'], ['reload', 'mode.reload']];
  verdictFilters.splice(3, 0, ['image_generation', 'result.imageGeneration'], ['deep_research', 'result.deepResearch']);
  document.querySelector<HTMLElement>('#filters')!.innerHTML = verdictFilters.map(([value, label]) => `<button class="filter-button ${filter === value ? 'active' : ''}" data-filter="${value}">${escapeHtml(t(language, label))}</button>`).join('');
  document.querySelector<HTMLElement>('#mode-filters')!.innerHTML = modeFilters.map(([value, label]) => `<button class="filter-button ${modeFilter === value ? 'active' : ''}" data-mode-filter="${value}">${escapeHtml(t(language, label))}</button>`).join('');

  const visible = state.turns.filter((turn) =>
    (filter === 'all' || displayedVerdict(turn) === filter) &&
    (modeFilter === 'all' || turn.captureMode === modeFilter)
  );
  if (!visible.some((turn) => turn.captureId === selectedId)) selectedId = visible[0]?.captureId ?? null;
  const rows = document.querySelector<HTMLElement>('#rows');
  const empty = document.querySelector<HTMLElement>('#empty');
  if (rows) rows.innerHTML = visible.map((turn) => `<tr data-id="${escapeHtml(turn.captureId)}" class="${selectedId === turn.captureId ? 'selected' : ''}"><td class="mono">${escapeHtml(formatTime(turn.observedAt, language))}</td><td><span class="tag ${turn.captureMode === 'live' ? 'signal' : 'amber'}">${escapeHtml(captureModeLabel(turn.captureMode, language))}</span></td><td>${escapeHtml(requestedModelLabel(turn, language))}</td><td>${escapeHtml(recordedModelLabel(turn, language))}</td><td>${escapeHtml(displayedVerdict(turn) === 'conflict' ? t(language, 'result.routeConflict') : displayedRouteModel(turn) ? modelLabel(displayedRouteModel(turn), language) : t(language, 'value.unavailable'))}</td><td><span class="tag ${turnTone(turn)}">${escapeHtml(turnResultLabel(turn, language))}</span></td><td class="mono muted">${escapeHtml(routeSourcesLabel(turn, language))}</td></tr>`).join('');
  if (empty) empty.style.display = visible.length ? 'none' : 'block';
  renderDetail(selectedTurn(visible), language);
  document.querySelector<HTMLElement>('#health')!.innerHTML = `<div class="timeline"><div class="timeline-item signal"><strong>${escapeHtml(t(language, 'health.lastSuccess'))}</strong><p>${escapeHtml(formatTime(state.parserHealth.lastSuccessAt, language))}</p></div><div class="timeline-item ${state.parserHealth.consecutiveFailures ? 'danger' : ''}"><strong>${escapeHtml(t(language, 'health.lastFailure'))}</strong><p>${escapeHtml(formatTime(state.parserHealth.lastFailureAt, language))} · ${escapeHtml(t(language, 'health.failures', { count: state.parserHealth.consecutiveFailures }))}</p></div><div class="timeline-item"><strong>${escapeHtml(t(language, 'health.activeMode'))}</strong><p>${escapeHtml(captureModeLabel(state.settings.captureMode, language))}</p></div></div>`;
  document.querySelectorAll<HTMLElement>('[data-filter]').forEach((button) => button.addEventListener('click', () => { filter = button.dataset.filter as RouteVerdict | 'all'; render(state); }));
  document.querySelectorAll<HTMLElement>('[data-mode-filter]').forEach((button) => button.addEventListener('click', () => { modeFilter = button.dataset.modeFilter as CaptureMode | 'all'; render(state); }));
  document.querySelectorAll<HTMLElement>('[data-id]').forEach((row) => row.addEventListener('click', () => { selectedId = row.dataset.id ?? null; render(state); }));
}

bindThemeToggle(render);
bindLanguageSwitch(async (uiLanguage) => {
  if (state?.settings.uiLanguage === uiLanguage) return;
  const response = await send({ type: 'route:update-settings', settings: { uiLanguage } });
  if (!response.ok) return;
  if (response.state) render(response.state);
});
document.querySelector('#export-json')?.addEventListener('click', async () => {
  // The export carries every record's full field inventory, so a debug export loses nothing.
  const response = await send({ type: 'route:raw-fields', captureIds: state.turns.map((turn) => turn.captureId) });
  const raw = response.ok ? response.rawFields ?? {} : {};
  const exported = sanitizedExport(state);
  const keepIds = state.settings.includeRequestIdsInExport;
  const turns = exported.turns.map((turn, index) => {
    const inventory = raw[state.turns[index]?.captureId ?? ''];
    return inventory ? { ...turn, rawFields: keepIds ? inventory : redactInventoryIds(inventory) } : turn;
  });
  download(`route-inspector-${Date.now()}.json`, JSON.stringify({ ...exported, turns }, null, 2), 'application/json');
});
document.querySelector('#export-md')?.addEventListener('click', () => download(`route-inspector-${Date.now()}.md`, buildMarkdownReport(state, state.settings.uiLanguage), 'text/markdown'));
document.querySelector('#clear')?.addEventListener('click', async () => {
  if (!confirm(t(state.settings.uiLanguage, 'confirm.clearAll'))) return;
  const response = await send({ type: 'route:clear' });
  if (!response.ok) return;
  if (response.state) render(response.state);
  toast(t(state.settings.uiLanguage, 'toast.cleared'));
});

subscribe(render);
void getState().then(render);
