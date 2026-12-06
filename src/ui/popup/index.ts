import { buildMarkdownReport } from '../../core/privacy';
import { classifyPageConnection, displayTabId, type PageConnection } from '../../core/page-scope';
import { isStaleState } from '../../core/state';
import type { CaptureMode, InspectorState, UiLanguage } from '../../core/types';
import {
  captureModeLabel,
  escapeHtml,
  formatDuration,
  formatTime,
  getState,
  latestForTab,
  latestPowForTab,
  modelLabelSourcesLabel,
  modelLabel,
  recordedModelLabel,
  requestedModelLabel,
  recordRouteSourcesLabel,
  linkedLiveResult,
  send,
  subscribe,
  displayedRouteModel,
  displayedVerdict,
  turnResultLabel,
  turnTone
} from '../shared/client';
import { applyStaticTranslations, bindLanguageSwitch, t, type TranslationKey } from '../shared/i18n';
import { applyTheme, bindThemeToggle } from '../shared/theme';
import type { BridgePingRequest } from '../../shared/messages';

const hero = document.querySelector<HTMLElement>('#hero');
const metrics = document.querySelector<HTMLElement>('#metrics');
const captureStatus = document.querySelector<HTMLElement>('#capture-status');
const recordCount = document.querySelector<HTMLElement>('#record-count');
const modeHint = document.querySelector<HTMLElement>('#mode-hint');
const overlayState = document.querySelector<HTMLElement>('#overlay-state');
const powHex = document.querySelector<HTMLElement>('#pow-hex');
const powDecimal = document.querySelector<HTMLElement>('#pow-decimal');
const footerMachine = document.querySelector<HTMLElement>('#footer-machine');
const footerStatus = document.querySelector<HTMLElement>('#footer-status');
const pageNotice = document.querySelector<HTMLElement>('#page-notice');
const pageNoticeText = document.querySelector<HTMLElement>('#page-notice-text');
let activeTab: chrome.tabs.Tab | undefined;
let pageConnection: PageConnection = 'unsupported';
let connectionProbe = 0;
const allowedOrigins = new Set(__ROUTE_INSPECTOR_ALLOWED_ORIGINS__);
let state: InspectorState;
let feedbackKey: TranslationKey | null = null;
let feedbackTimer: number | null = null;

function pageDisconnected(): boolean {
  return pageConnection === 'needs_refresh';
}

function footerState(turnExists: boolean): { key: TranslationKey; tone: string } {
  if (!state.settings.autoCaptureEnabled) return { key: 'status.paused', tone: 'idle' };
  if (pageDisconnected()) return { key: 'status.pageDisconnected', tone: 'amber' };
  if (state.settings.captureMode === 'live') return { key: 'status.liveListening', tone: 'signal' };
  return turnExists
    ? { key: 'status.reloadCaptured', tone: 'signal' }
    : { key: 'status.waitingReload', tone: 'amber' };
}

function renderFooterStatus(key: TranslationKey, tone: string): void {
  if (footerStatus) footerStatus.textContent = t(state.settings.uiLanguage, key);
  if (footerMachine) footerMachine.dataset.tone = tone;
}

function showFeedback(key: TranslationKey, tone = 'signal'): void {
  feedbackKey = key;
  if (feedbackTimer !== null) window.clearTimeout(feedbackTimer);
  renderFooterStatus(key, tone);
  feedbackTimer = window.setTimeout(() => {
    feedbackKey = null;
    feedbackTimer = null;
    const turn = latestForTab(state, displayTabId(state, activeTab, allowedOrigins), state.settings.captureMode);
    const persistent = footerState(Boolean(turn));
    renderFooterStatus(persistent.key, persistent.tone);
  }, 1800);
}

function render(next: InspectorState): void {
  if (isStaleState(state, next)) return;
  state = next;
  const language = state.settings.uiLanguage;
  const mode = state.settings.captureMode;
  const tabId = displayTabId(state, activeTab, allowedOrigins);
  const turn = latestForTab(state, tabId, mode);
  const pow = latestPowForTab(state, tabId);
  applyStaticTranslations(language);
  applyTheme(state.settings);
  document.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((button) => {
    button.classList.toggle('active', button.dataset.mode === mode);
    button.setAttribute('aria-pressed', String(button.dataset.mode === mode));
  });
  document.querySelectorAll<HTMLButtonElement>('[data-overlay]').forEach((button) => {
    const active = (button.dataset.overlay === 'show') === state.settings.overlayEnabled;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  if (overlayState) overlayState.textContent = t(language, state.settings.overlayEnabled ? 'overlay.visible' : 'overlay.hidden');
  if (modeHint) modeHint.textContent = t(language, mode === 'live' ? 'mode.liveHint' : 'mode.reloadHint');
  if (recordCount) recordCount.textContent = t(language, 'footer.records', { count: state.turns.length });
  if (powHex) powHex.textContent = pow?.rawHex ?? t(language, 'pow.notCaptured');
  if (powDecimal) powDecimal.textContent = pow?.decimal ?? '—';
  const persistentFooter = footerState(Boolean(turn));
  renderFooterStatus(feedbackKey ?? persistentFooter.key, feedbackKey ? 'signal' : persistentFooter.tone);
  if (captureStatus) {
    captureStatus.textContent = !state.settings.autoCaptureEnabled
      ? t(language, 'status.paused')
      : pageDisconnected()
      ? t(language, 'status.pageDisconnected')
      : t(language, mode === 'live' ? 'status.liveListening' : turn ? 'status.reloadCaptured' : 'status.waitingReload');
    captureStatus.className = `signal-pill ${state.settings.autoCaptureEnabled && !pageDisconnected() ? 'live' : ''}`;
  }
  if (pageNotice && pageNoticeText) {
    pageNotice.hidden = !pageDisconnected();
    if (pageConnection === 'needs_refresh') pageNoticeText.textContent = t(language, 'page.refreshNotice');
  }
  if (hero) {
    const tone = turnTone(turn);
    const leftModel = turn ? requestedModelLabel(turn, language) : '—';
    const rightModel = !turn
      ? '—'
      : displayedVerdict(turn) === 'conflict'
      ? t(language, 'result.routeConflict')
      : displayedRouteModel(turn) ? modelLabel(displayedRouteModel(turn), language) : t(language, 'value.unavailable');
    const recordedModel = turn ? recordedModelLabel(turn, language) : '—';
    // A linked reload's models and source come from the live capture; label them so and keep the reload's own source apart.
    const linked = linkedLiveResult(turn);
    const sourceLines = linked
      ? `<div class="route-source-line"><span>${escapeHtml(t(language, 'field.liveRoute'))}</span><code>${escapeHtml(linked.routeModelSources.join(' + '))} · ${escapeHtml(formatTime(linked.startedAt, language))}</code></div><div class="route-source-line"><span>${escapeHtml(t(language, 'field.reloadRoute'))}</span><code>${escapeHtml(recordRouteSourcesLabel(turn, language))}</code></div>`
      : `<div class="route-source-line"><span>${escapeHtml(t(language, 'field.route'))}</span><code>${escapeHtml(recordRouteSourcesLabel(turn, language))}</code></div>`;
    hero.innerHTML = `<div class="eyebrow">${escapeHtml(captureModeLabel(mode, language))} / ${turn ? escapeHtml(formatTime(turn.observedAt, language)) : escapeHtml(t(language, 'value.waiting'))}</div><div class="route-lockup"><div class="route-model"><small>${escapeHtml(t(language, linked ? 'field.liveRequested' : 'field.requested'))}</small><strong>${escapeHtml(leftModel)}</strong></div><div class="route-arrow">→</div><div class="route-model"><small>${escapeHtml(t(language, linked ? 'field.liveResponseRoute' : 'field.responseRoute'))}</small><strong>${escapeHtml(rightModel)}</strong></div></div><div class="verdict-line"><b class="${tone}-text">${escapeHtml(turnResultLabel(turn, language))}</b><span class="tag ${tone}">${escapeHtml(captureModeLabel(mode, language))}</span></div>${sourceLines}<div class="route-source-line"><span>${escapeHtml(t(language, 'field.label'))}</span><code>${escapeHtml(recordedModel)} · ${escapeHtml(modelLabelSourcesLabel(turn, language))}</code></div>`;
  }
  if (metrics) metrics.innerHTML = `<div class="metric"><span class="metric-label">${escapeHtml(t(language, 'field.mode'))}</span><span class="metric-value">${escapeHtml(captureModeLabel(mode, language))}</span></div><div class="metric"><span class="metric-label">${escapeHtml(t(language, 'field.duration'))}</span><span class="metric-value">${escapeHtml(formatDuration(turn?.durationMs ?? null))}</span></div><div class="metric"><span class="metric-label">${escapeHtml(t(language, 'field.adapter'))}</span><span class="metric-value">${escapeHtml(turn?.sources.join('+') ?? '—')}</span></div>`;
  if (hero && turn?.taskKind === 'deep_research') hero.insertAdjacentHTML('beforeend',
    `<div class="route-source-line"><span>${escapeHtml(t(language, 'field.planningModel'))}</span><code>${escapeHtml(turn.routeModel ?? '—')}</code></div><div class="route-source-line"><span>${escapeHtml(t(language, 'field.reportModel'))}</span><code>${escapeHtml(turn.researchReportModel ?? '—')}</code></div>`);
}

async function probePageConnection(): Promise<void> {
  const probe = ++connectionProbe;
  const tab = activeTab;
  // An optimistic probe yields "connected" only for a supported, fully loaded tab worth asking.
  let next = classifyPageConnection(tab, allowedOrigins, { bridgeReachable: true });
  if (next === 'connected' && tab?.id !== undefined) {
    const bridgeReachable = await chrome.tabs.sendMessage<BridgePingRequest, { ok?: boolean } | undefined>(tab.id, { type: 'route:bridge-ping' })
      .then((response) => response?.ok === true, () => false);
    next = classifyPageConnection(tab, allowedOrigins, { bridgeReachable });
  }
  if (probe !== connectionProbe) return;
  pageConnection = next;
  if (state) render(state);
}

async function setLanguage(uiLanguage: UiLanguage): Promise<void> {
  if (state?.settings.uiLanguage === uiLanguage) return;
  const response = await send({ type: 'route:update-settings', settings: { uiLanguage } });
  if (!response.ok) return;
  if (response.state) render(response.state);
}

async function setMode(mode: CaptureMode): Promise<void> {
  const response = await send({ type: 'route:update-settings', settings: { captureMode: mode } });
  if (!response.ok) return;
  if (response.state) render(response.state);
  showFeedback(mode === 'live' ? 'status.switchedLive' : 'status.switchedReload');
}

async function setOverlayEnabled(overlayEnabled: boolean): Promise<void> {
  const response = await send({
    type: 'route:update-settings',
    settings: overlayEnabled
      ? { overlayEnabled: true, overlayMode: 'full', overlayMinimized: false }
      : { overlayEnabled: false }
  });
  if (!response.ok) return;
  if (response.state) render(response.state);
  showFeedback(overlayEnabled ? 'status.overlayShown' : 'status.overlayHidden');
}

bindThemeToggle(render);
bindLanguageSwitch(setLanguage);
document.querySelectorAll<HTMLButtonElement>('[data-mode]').forEach((button) => button.addEventListener('click', () => {
  const mode = button.dataset.mode;
  if (mode === 'live' || mode === 'reload') void setMode(mode);
}));
document.querySelectorAll<HTMLButtonElement>('[data-overlay]').forEach((button) => button.addEventListener('click', () => {
  void setOverlayEnabled(button.dataset.overlay === 'show');
}));
document.querySelector('#dashboard')?.addEventListener('click', () => void send({ type: 'route:open-dashboard' }));
document.querySelector('#options')?.addEventListener('click', () => void chrome.runtime.openOptionsPage());
document.querySelector('#page-refresh')?.addEventListener('click', async () => {
  if (activeTab?.id === undefined) return;
  await chrome.tabs.reload(activeTab.id);
  window.close();
});
document.querySelector('#copy')?.addEventListener('click', async () => {
  const turn = latestForTab(state, displayTabId(state, activeTab, allowedOrigins), state.settings.captureMode);
  if (!turn) return showFeedback('status.noRecord', 'amber');
  await navigator.clipboard.writeText(buildMarkdownReport({ ...state, turns: [turn] }, state.settings.uiLanguage));
  showFeedback('status.summaryCopied');
});

void (async () => {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTab = tabs[0];
  chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
    if (change.url === undefined && change.status === undefined) return;
    if (tabId !== activeTab?.id) return;
    activeTab = tab;
    if (state) render(state);
    void probePageConnection();
  });
  void probePageConnection();
  subscribe(render);
  render(await getState(activeTab?.id));
})();
