import type { CaptureContext, CaptureMode, InspectorState, RouteTurn, UiLanguage } from '../core/types';
import { hasResponseEvidence, latestInContext, newerContext, normalizeCaptureContext } from '../core/capture-context';
import { conversationIdFromPathname } from '../core/chatgpt-path';
import { linkedLiveResult } from '../core/live-results';
import { isStaleState } from '../core/state';
import { isPageBridgeEnvelope, type RuntimeRequest, type RuntimeResponse } from '../shared/messages';
import { AUTHOR_LINK, AUTHOR_TEXT } from '../ui/shared/branding';
import { t } from '../ui/shared/i18n';
import { formatTime, overlayPrimaryRouteText, overlayRouteText, overlayVerdictCopy } from '../ui/shared/overlay';
import { paintThemeToggle } from '../ui/shared/theme';
import { workModeHintMarkup, workModeHintStyles } from '../ui/shared/work-mode-hint';

let state: InspectorState | null = null;
let host: HTMLElement | null = null;
let ownTabId: number | null = null;
let scanTimer: number | null = null;
let scanRunning = false;
let captureContext: CaptureContext | null = null;
const DOM_FALLBACK_DELAY_MS = 1200;
const seenDomRoutes = new Set<string>();
let domPathname = location.pathname;
const nodeIdentities = new WeakMap<HTMLElement, {
  pathname: string; messageId: string | null; contextId: string | null; observedAt: number; blocked: boolean;
}>();
const domSelector = '[data-message-author-role="assistant"][data-message-model-slug]';
let renderedSignature = '';
let captureGeneration = 0;
let waitingObservations = 0;
const MAX_STARTUP_OBSERVATIONS = 128;
let runtimeDisconnected = false;
let disconnectedDismissed = false;

async function sendToRuntime(request: RuntimeRequest): Promise<RuntimeResponse> {
  try {
    if (runtimeDisconnected || typeof chrome === 'undefined' || typeof chrome.runtime?.sendMessage !== 'function') {
      throw new Error('Extension context invalidated.');
    }
    return await chrome.runtime.sendMessage<RuntimeRequest, RuntimeResponse>(request);
  } catch (error) {
    if (!runtimeDisconnected && error instanceof Error && /extension context invalidated/i.test(error.message)) {
      runtimeDisconnected = true;
      captureGeneration++;
      pendingContext = null;
      if (scanTimer !== null) { window.clearTimeout(scanTimer); scanTimer = null; }
      render();
    }
    throw error;
  }
}

function trackDomNodes(blocked = state?.settings.autoCaptureEnabled === false): HTMLElement[] {
  if (domPathname !== location.pathname) {
    domPathname = location.pathname;
    seenDomRoutes.clear();
  }
  const nodes = [...document.querySelectorAll<HTMLElement>(domSelector)];
  for (const node of nodes) {
    const identity = nodeIdentities.get(node);
    const messageId = node.getAttribute('data-message-id');
    if (!identity || identity.contextId === null || (messageId !== null && messageId !== identity.messageId)) {
      // SPA DOM mutations can precede delivery of the MAIN-world context message.
      // Leave new nodes unbound until the context for their actual URL arrives.
      const contextId = captureContext?.pageUrl === `${location.origin}${domPathname}` ? captureContext.id : null;
      nodeIdentities.set(node, { pathname: domPathname, messageId, contextId,
        observedAt: identity?.messageId === messageId ? identity.observedAt : Date.now(),
        blocked: blocked || Boolean(identity?.messageId === messageId && identity.blocked) });
    }
    if (blocked) nodeIdentities.get(node)!.blocked = true;
  }
  return nodes;
}

function publishCaptureControl(): void {
  if (!state) return;
  window.postMessage({
    source: 'chatgpt-route-inspector-control', version: 1,
    revision: state.revision ?? 0,
    autoCaptureEnabled: state.settings.autoCaptureEnabled,
    captureMode: state.settings.captureMode,
    clearedAt: state.clearedAt ?? null
  }, location.origin);
}

function acceptState(next: InspectorState): boolean {
  if (runtimeDisconnected) return false;
  if (isStaleState(state, next)) return false;
  if (!next.settings.autoCaptureEnabled) captureGeneration++;
  // Stamp nodes while the old paused state still applies, including mutations queued at resume.
  if (!next.settings.autoCaptureEnabled || state?.settings.autoCaptureEnabled === false) trackDomNodes(true);
  if (state?.clearedAt !== next.clearedAt) {
    seenDomRoutes.clear();
    if (next.clearedAt && captureContext && Date.parse(next.clearedAt) >= (captureContext.visitStartedAt ?? captureContext.documentStartedAt)) {
      captureContext = { ...captureContext, reloadEligible: false };
    }
  }
  state = next;
  publishCaptureControl();
  render();
  scheduleReloadDomScan();
  return true;
}

let stateRetryDelay = 250;
async function initializeState(): Promise<void> {
  while (!runtimeDisconnected) {
    try {
      const response = await sendToRuntime({ type: 'route:get-state' });
      if (response.ok && response.state && Number.isInteger(response.tabId)) {
        ownTabId = response.tabId!;
        acceptState(response.state);
        render();
        return;
      }
    } catch {
      // Keep readiness pending until a retry establishes both settings and tab scope.
    }
    if (runtimeDisconnected) return;
    await new Promise<void>((resolve) => window.setTimeout(resolve, stateRetryDelay));
    stateRetryDelay = Math.min(stateRetryDelay * 2, 5000);
  }
}
let pendingContext: CaptureContext | null = null;
let contextSyncRunning = false;
let contextRetryScheduled = false;
let contextRetryDelay = 250;
const stateReady = initializeState();

async function syncContext(): Promise<void> {
  if (runtimeDisconnected || contextSyncRunning || !pendingContext) return;
  contextSyncRunning = true;
  await stateReady;
  if (runtimeDisconnected || !pendingContext) { contextSyncRunning = false; return; }
  const next = pendingContext;
  try {
    const response = await sendToRuntime({ type: 'route:context', context: next });
    if (response.ok) {
      if (pendingContext === next) pendingContext = null;
      contextRetryDelay = 250;
      if (response.state) acceptState(response.state);
    }
  } catch {
    // Retain the latest context until the background worker acknowledges it.
  } finally {
    contextSyncRunning = false;
    if (!runtimeDisconnected && pendingContext && !contextRetryScheduled) {
      contextRetryScheduled = true;
      window.setTimeout(() => {
        contextRetryScheduled = false;
        void syncContext();
      }, contextRetryDelay);
      contextRetryDelay = Math.min(contextRetryDelay * 2, 5000);
    }
  }
}

function currentTurn(): RouteTurn | null {
  if (!state || !captureContext || ownTabId === null || captureContext.pageUrl !== `${location.origin}${location.pathname}`) return null;
  return latestInContext({ ...state, captureContexts: { [ownTabId]: captureContext } }, ownTabId, state.settings.captureMode);
}

function currentPowReading() {
  if (!state) return null;
  if (ownTabId !== null) return state.powReadings.find((reading) => reading.tabId === ownTabId) ?? null;
  return state.powReadings.find((reading) => reading.tabId === null) ?? null;
}

function modeLabel(mode: CaptureMode, language: UiLanguage): string {
  return t(language, mode === 'live' ? 'mode.live' : 'mode.reload');
}

function routeSource(turn: RouteTurn | null, language: UiLanguage): string {
  return turn?.routeModelSources.join(' + ') || t(language, 'value.noRouteField');
}

function labelSource(turn: RouteTurn | null, language: UiLanguage): string {
  return turn?.modelLabelSources.join(' + ') || t(language, 'value.noLabelField');
}

function labelValue(turn: RouteTurn | null, language: UiLanguage): string {
  if (turn?.modelLabelConflict) return t(language, 'value.labelConflict');
  return turn?.modelLabel ?? '—';
}

function escapeHtml(value: unknown): string {
  return String(value ?? '—').replace(/[&<>'"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[char] ?? char);
}

function conversationIdFromPath(): string | null {
  return conversationIdFromPathname(location.pathname);
}

function hasCurrentDocumentConversationRecord(): boolean {
  if (!state || ownTabId === null) return false;
  const conversationId = conversationIdFromPath();
  if (!conversationId) return false;
  return state.turns.some((turn) =>
    turn.tabId === ownTabId &&
    turn.captureMode === 'reload' &&
    turn.conversationId === conversationId &&
    turn.phase === 'completed' &&
    turn.sources.includes('conversation_record') &&
    turn.captureContextId === captureContext?.id &&
    hasResponseEvidence(turn)
  );
}

async function scanReloadDom(): Promise<void> {
  if (runtimeDisconnected || !captureContext?.reloadEligible || scanRunning || !state?.settings.autoCaptureEnabled ||
    captureContext.pageUrl !== `${location.origin}${location.pathname}`) return;
  if (hasCurrentDocumentConversationRecord()) return;
  const context = captureContext;
  scanRunning = true;
  try {
    const pathname = location.pathname;
    const conversationId = conversationIdFromPath();
    if (!conversationId) return;
    const nodes = trackDomNodes();
    for (const [index, node] of nodes.entries()) {
      if (runtimeDisconnected || location.pathname !== pathname || captureContext?.id !== context.id || !captureContext.reloadEligible || !state?.settings.autoCaptureEnabled) break;
      const identity = nodeIdentities.get(node);
      if (!node.isConnected || identity?.pathname !== pathname || identity.contextId !== context.id || identity.blocked ||
        identity.observedAt <= Date.parse(state.clearedAt ?? '')) continue;
      const model = node.getAttribute('data-message-model-slug')?.trim() ?? '';
      if (!model || model.length > 256) continue;
      const messageKey = node.getAttribute('data-message-id') ?? String(index);
      const key = `${pathname}\u0000${messageKey}\u0000${model}`;
      if (seenDomRoutes.has(key)) continue;

      const observedAt = new Date().toISOString();
      try {
        const response = await sendToRuntime({
          type: 'route:observation',
          observation: {
            captureId: crypto.randomUUID(),
            captureContextId: context.id,
            source: 'assistant_dom',
            captureMode: 'reload',
            phase: 'completed',
            observedAt,
            startedAt: new Date(identity.observedAt).toISOString(),
            completedAt: observedAt,
            pageUrl: `${location.origin}${pathname}`,
            conversationId,
            domModelSlug: model
          }
        });
        if (response.ok) {
          if (seenDomRoutes.size >= 1000) seenDomRoutes.delete(seenDomRoutes.values().next().value!);
          seenDomRoutes.add(key);
          if (response.state) acceptState(response.state);
        }
      } catch {
        // A transient extension reload leaves the node eligible for a later scan.
      }
    }
    render();
  } finally {
    scanRunning = false;
  }
}

function scheduleReloadDomScan(): void {
  if (runtimeDisconnected || scanTimer !== null) return;
  scanTimer = window.setTimeout(() => {
    scanTimer = null;
    void scanReloadDom();
  }, DOM_FALLBACK_DELAY_MS);
}

async function runAction(request: RuntimeRequest): Promise<void> {
  try {
    const response = await sendToRuntime(request);
    if (!response.ok) throw new Error(response.error ?? 'Extension action failed.');
    if (response.state) acceptState(response.state);
  } catch {
    if (!runtimeDisconnected) window.alert(t(state?.settings.uiLanguage ?? 'en', 'overlay.actionFailed'));
  }
}

function updateSettings(settings: Partial<InspectorState['settings']>): Promise<void> {
  return runAction({ type: 'route:update-settings', settings });
}

const overlayThemeStyles = `
  :host {
    all: initial;
    color-scheme: dark;
    --ri-bg: #10130f;
    --ri-panel: #171b16;
    --ri-control: #121612;
    --ri-hover: #141914;
    --ri-text: #f3f5ec;
    --ri-button-text: #dfe4d8;
    --ri-muted: #899382;
    --ri-line-strong: #404a3b;
    --ri-secondary: #697461;
    --ri-line: #30372d;
    --ri-signal: #a9f04d;
    --ri-amber: #efb55d;
    --ri-danger: #f07868;
    --ri-task: #c4a7ff;
    --ri-cyan: #75c5d8;
  }
  :host([data-route-theme="light"]) {
    color-scheme: light;
    --ri-bg: #fff;
    --ri-panel: #f5f7f8;
    --ri-control: #f7f8fa;
    --ri-hover: #f1f4f6;
    --ri-text: #20252b;
    --ri-button-text: #313942;
    --ri-muted: #59636e;
    --ri-line-strong: #c3ccd4;
    --ri-secondary: #717c87;
    --ri-line: #dce1e5;
    --ri-signal: #326b1b;
    --ri-amber: #815112;
    --ri-danger: #a72e23;
    --ri-task: #6341a3;
    --ri-cyan: #146577;
  }
`;

function render(): void {
  if (!state?.settings.overlayEnabled || disconnectedDismissed) {
    host?.remove();
    host = null;
    renderedSignature = '';
    return;
  }
  if (!host?.isConnected) {
    host = document.createElement('div');
    host.id = 'chatgpt-route-inspector-root';
    document.documentElement.append(host);
    host.attachShadow({ mode: 'open' });
    renderedSignature = '';
  }
  const root = host.shadowRoot;
  if (!root) return;
  const themeChanged = host.dataset.routeTheme !== state.settings.theme;
  if (themeChanged) host.dataset.routeTheme = state.settings.theme;
  const language = state.settings.uiLanguage;
  if (runtimeDisconnected) {
    if (renderedSignature === 'disconnected') return;
    renderedSignature = 'disconnected';
    root.innerHTML = `<style>${overlayThemeStyles}.disconnected{position:fixed;right:18px;bottom:18px;z-index:2147483647;box-sizing:border-box;width:356px;max-width:calc(100vw - 36px);padding:16px;border:1px solid var(--ri-amber);background:var(--ri-bg);color:var(--ri-text);font:14px/1.5 sans-serif;box-shadow:0 12px 40px #0006}.disconnected p{margin:8px 0 12px}.disconnected button{margin-right:8px;padding:7px 10px;border:1px solid var(--ri-secondary);background:var(--ri-panel);color:var(--ri-text);cursor:pointer}.disconnected button:focus-visible{outline:2px solid var(--ri-signal)}</style>
      <section class="disconnected" role="status"><strong>ROUTE INSPECTOR</strong><p>${escapeHtml(t(language, 'overlay.disconnected'))}</p><button id="reconnect">${escapeHtml(t(language, 'overlay.refreshPage'))}</button><button id="dismiss-disconnected">${escapeHtml(t(language, 'overlay.hide'))}</button></section>`;
    root.getElementById('reconnect')?.addEventListener('click', () => location.reload());
    root.getElementById('dismiss-disconnected')?.addEventListener('click', () => { disconnectedDismissed = true; render(); });
    return;
  }
  const mode = state.settings.captureMode;
  const overlayMode = state.settings.overlayMode ?? (state.settings.overlayMinimized ? 'compact' : 'full');
  const turn = currentTurn();
  const pow = currentPowReading();
  // Saved conversations do not keep the reroute field: a reload shows the live verdict of the same answer.
  const linked = linkedLiveResult(turn);
  const signature = JSON.stringify([language, mode, overlayMode, linked && [linked.captureId, linked.verdict, linked.requestedModel, linked.routeModel],
    turn && [turn.phase, turn.verdict, turn.requestedModel, turn.routeModel, turn.modelLabel, turn.modelLabelConflict, turn.researchReportModel,
      turn.routeModelSources, turn.modelLabelSources, turn.sources], pow?.rawHex, pow?.decimal]);
  if (signature === renderedSignature) {
    if (themeChanged) paintThemeToggle(root.querySelector('#theme-toggle'), state.settings);
    return;
  }
  renderedSignature = signature;
  const ownCopy = overlayVerdictCopy(turn, mode, language);
  const linkedCopy = linked && turn ? overlayVerdictCopy({ ...turn, captureMode: 'live', verdict: linked.verdict, routeModelSources: linked.routeModelSources }, 'live', language) : null;
  // A reload linked to its own live record shows the live verdict, marked live in the status, hint and labels:
  // the reload itself did not read those fields.
  const copy = linkedCopy && linked ? { ...linkedCopy, label: t(language, 'live.mismatch') } : ownCopy;
  const statusMarkup = !linked && turn?.verdict === 'work_unverifiable'
    ? workModeHintMarkup(language)
    : `<span class="status">${escapeHtml(copy.label)}</span>`;
  const routeModel = linked ? linked.routeModel ?? '—' : overlayRouteText(turn, language);
  const routeModelMarkup = turn?.taskKind === 'deep_research'
    ? [overlayPrimaryRouteText(turn, language) ?? '—', turn.researchReportModel ?? '—'].map(model => `<span class="route-stage">${escapeHtml(model)}</span>`).join(' / ')
    : escapeHtml(routeModel);
  const hint = linked
    ? t(language, 'overlay.fromLiveHint', { time: formatTime(linked.startedAt, language) })
    : t(language, mode === 'live' ? 'overlay.liveHint' : 'overlay.reloadHint');
  const requestedLabel = t(language, linked ? 'field.liveRequested' : 'field.requested');
  const routeLabel = t(language, linked ? 'field.liveResponseRoute' : 'field.responseRoute');
  const sourceRows = linked
    ? `<span>${escapeHtml(t(language, 'field.liveRoute'))}</span><code>${escapeHtml(linked.routeModelSources.join(' + '))}</code>
          <span>${escapeHtml(t(language, 'field.reloadRoute'))}</span><code>${escapeHtml(routeSource(turn, language))}</code>`
    : `<span>${escapeHtml(t(language, 'field.route'))}</span><code>${escapeHtml(routeSource(turn, language))}</code>`;
  const requestedModel = turn?.requestedModel ?? linked?.requestedModel ?? (mode === 'reload' && turn ? t(language, 'value.reloadNoRequest') : null);
  const powRaw = pow?.rawHex ?? t(language, 'pow.notCaptured');
  const powDecimal = pow?.decimal ?? '—';
  const powInline = pow
    ? language === 'zh' ? `${pow.rawHex}（${pow.decimal}）` : `${pow.rawHex} (${pow.decimal})`
    : t(language, 'pow.notCaptured');
  const styles = `
    <style>
      ${workModeHintStyles}
      ${overlayThemeStyles}*{box-sizing:border-box}.probe{position:fixed;right:18px;bottom:18px;z-index:2147483647;width:356px;color:var(--ri-text);background:var(--ri-bg);border:1px solid var(--ri-line-strong);box-shadow:0 24px 64px rgba(0,0,0,.42);font-family:"Bahnschrift","Avenir Next Condensed",sans-serif}.head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:10px 11px;border-bottom:1px solid var(--ri-line)}.brand{display:flex;align-items:center;gap:8px;min-width:0}.brand-copy{display:grid;gap:2px;min-width:0}.brand-line{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 7px}.radar{width:17px;height:17px;border:1px solid var(--ri-secondary);border-radius:50%;position:relative;flex:0 0 auto}.radar:after{content:"";position:absolute;inset:5px;border-radius:50%;background:var(--ri-signal);box-shadow:0 0 12px var(--ri-signal)}.title{font:700 11px/1.1 "Cascadia Mono",monospace;letter-spacing:.08em;text-transform:uppercase;white-space:nowrap}.author{color:var(--ri-cyan);font:700 8px/1.1 "Bahnschrift",sans-serif;text-decoration:none;text-underline-offset:2px;white-space:nowrap}.author:hover{text-decoration:underline}.head-tools{display:flex;align-items:center;gap:8px}.status{max-width:130px;text-align:right;font:10px/1.25 "Cascadia Mono",monospace;color:${copy.tone === 'normal' ? 'var(--ri-signal)' : copy.tone === 'danger' ? 'var(--ri-danger)' : 'var(--ri-amber)'}}.icon-button{position:relative;display:grid;place-items:center;width:24px;height:22px;border:1px solid var(--ri-line-strong);background:var(--ri-panel);color:var(--ri-button-text);cursor:pointer;font:700 14px/1 "Cascadia Mono",monospace}.icon-button:hover{border-color:var(--ri-signal);color:var(--ri-signal)}.icon-button:after{content:attr(data-tooltip);position:absolute;top:calc(100% + 6px);right:-1px;z-index:2;width:max-content;padding:5px 7px;border:1px solid #aaa;background:#f1f1f1;box-shadow:0 2px 5px rgba(0,0,0,.22);color:#222;font:13px/1.2 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;white-space:nowrap;pointer-events:none;opacity:0;visibility:hidden;transform:translateY(-2px);transition:opacity .08s ease,transform .08s ease}.icon-button:hover:after,.icon-button:focus-visible:after{opacity:1;visibility:visible;transform:translateY(0);transition-delay:.1s}.body{padding:12px}.modes{display:grid;grid-template-columns:1fr 1fr;gap:4px;margin-bottom:9px}.modes button{border:1px solid var(--ri-line);background:var(--ri-control);color:var(--ri-muted);padding:7px 6px;cursor:pointer;font:9px "Cascadia Mono",monospace}.modes button.active{border-color:var(--ri-signal);color:var(--ri-signal);background:rgba(169,240,77,.08);box-shadow:inset 3px 0 var(--ri-signal)}.hint{margin:0 1px 9px;color:var(--ri-muted);font:9px/1.4 "Cascadia Mono",monospace}.route{display:grid;grid-template-columns:1fr 24px 1fr;align-items:center;gap:6px;height:64px;padding:11px;background:var(--ri-panel);border:1px solid var(--ri-line)}.model small{display:block;color:var(--ri-muted);font:8px "Cascadia Mono",monospace;text-transform:uppercase;letter-spacing:.1em}.model b{display:block;height:18px;margin-top:4px;overflow:hidden;text-overflow:ellipsis;font-size:12px;line-height:18px;white-space:nowrap}.arrow{text-align:center;color:var(--ri-secondary)}.meta{display:grid;grid-template-columns:70px minmax(0,1fr);gap:5px 8px;margin-top:9px;color:var(--ri-muted);font:8px/1.4 "Cascadia Mono",monospace}.meta code{color:var(--ri-cyan);overflow-wrap:anywhere}.full-pow{display:grid;grid-template-columns:70px minmax(0,1fr);gap:8px;margin-top:8px;padding-top:8px;border-top:1px solid var(--ri-line);color:var(--ri-muted);font:8px/1.4 "Cascadia Mono",monospace}.full-pow code{color:var(--ri-cyan);overflow-wrap:anywhere}.actions{display:grid;grid-template-columns:1fr 1fr;gap:6px;margin-top:10px}.actions button{border:1px solid var(--ri-line-strong);background:var(--ri-panel);color:var(--ri-button-text);padding:7px;cursor:pointer;font:9px "Cascadia Mono",monospace}.actions button:hover{border-color:var(--ri-signal)}.actions .hide{color:var(--ri-amber);border-color:rgba(239,181,93,.55)}.danger .route{border-color:rgba(240,120,104,.65);box-shadow:inset 3px 0 var(--ri-danger)}.normal .route{border-color:rgba(169,240,77,.45);box-shadow:inset 3px 0 var(--ri-signal)}.compact{width:420px}.compact-hit{display:block;width:100%;padding:10px;border:0;background:var(--ri-bg);color:inherit;text-align:left;cursor:pointer}.compact-hit:hover{background:var(--ri-hover)}.compact-hit:focus-visible{outline:2px solid var(--ri-signal);outline-offset:-3px}.compact .route{padding:8px 10px}.compact .model b{font-size:13px}.compact-pow{display:flex;align-items:center;gap:10px;margin-top:7px;padding:8px 10px;border:1px solid var(--ri-line);background:var(--ri-control);color:var(--ri-muted);font:8px/1.2 "Cascadia Mono",monospace;text-transform:uppercase;letter-spacing:.06em}.compact-pow code{min-width:0;overflow:hidden;color:var(--ri-cyan);font:12px/1.2 "Cascadia Mono",monospace;text-overflow:ellipsis;white-space:nowrap;text-transform:none;letter-spacing:normal}.pow-divider{color:#566151;font:12px/1 "Cascadia Mono",monospace}@media(max-width:560px){.probe{right:8px;bottom:8px;max-width:calc(100vw - 16px)}}
      /* One shared scale for the full overlay and compact strip. */
      .probe{--type-meta:10px;--type-control:12px;--type-value:14px;--type-icon:16px;font-size:var(--type-icon)}
      .head{display:grid;grid-template-columns:minmax(0,1fr) auto}
      .head-tools{display:grid;grid-template-columns:minmax(0,auto) 24px 24px;align-items:center;min-width:0}
      .actions{grid-template-columns:1fr 1fr 32px}
      .actions .theme-icon{padding:0;font-size:var(--type-icon)}
      .status{min-width:0;max-width:116px;justify-self:end;text-align:right;white-space:normal}
      .probe:lang(en) .meta{grid-template-columns:max-content minmax(0,1fr);align-items:center}
      .probe:lang(en) .meta>span{white-space:nowrap}
      .probe:lang(zh) .status{margin-right:4px;font-size:12px;white-space:nowrap}
      .probe:lang(en) .status{font-size:11px;line-height:1.15;white-space:nowrap}
      .hint{white-space:normal;overflow-wrap:anywhere}
      .probe:lang(zh) .hint{white-space:nowrap}
      .compact-hit{font:inherit}
      .author,.status,.hint,.model small,.meta,.full-pow,.compact-pow{font-size:var(--type-meta)}
      .title,.modes button,.actions button,.full-pow code,.compact-pow code,.pow-divider{font-size:var(--type-control)}
      .full-pow>span{white-space:nowrap}
      .model b,.compact .model b{font-size:var(--type-value)}
      .route{grid-template-columns:minmax(0,1fr) 24px minmax(0,1fr)}
      .model{min-width:0}
      .icon-button,.arrow{font-size:var(--type-icon)}
      /* Match the current macOS AppKit tooltip metrics while keeping a stable web fallback. */
      .icon-button:after{
        content:attr(data-tooltip);
        position:absolute;
        top:calc(100% + 10px);
        right:-1px;
        z-index:2;
        box-sizing:border-box;
        width:max-content;
        max-width:min(240px,calc(100vw - 16px));
        padding:2px 6px;
        border:0;
        border-radius:0;
        background:rgba(255,255,255,.937255);
        -webkit-backdrop-filter:blur(12px) saturate(1.15);
        backdrop-filter:blur(12px) saturate(1.15);
        box-shadow:inset 0 0 0 1px rgba(0,0,0,.3),0 1px 2px rgba(0,0,0,.18);
        color:rgba(0,0,0,.847059);
        font:400 11px/14px system-ui,-apple-system,"Segoe UI",sans-serif;
        text-align:left;
        white-space:normal;
        overflow-wrap:anywhere;
        pointer-events:none;
        opacity:0;
        visibility:hidden;
        transform:none;
        transition:none;
      }
      .icon-button:hover:after{
        opacity:1;
        visibility:visible;
        transition:opacity .06s linear .42s;
      }
      .icon-button:focus-visible:after{
        opacity:1;
        visibility:visible;
        transition:none;
      }
      @media(forced-colors:active){
        .icon-button:after{
          background:Canvas;
          -webkit-backdrop-filter:none;
          backdrop-filter:none;
          box-shadow:inset 0 0 0 1px CanvasText;
          color:CanvasText;
        }
      }
      .mode-icon{display:block;background:currentColor}
      .compact-icon{width:8px;height:3px}
      .mini-icon{width:6px;height:6px;border-radius:1px}
      .mini,.mini-docked{--mini-accent:var(--ri-amber);--mini-accent-width:5px;--mini-edge-width:11px;right:0;bottom:76px;border-right:0;border-radius:4px 0 0 4px;box-shadow:calc(-1 * var(--mini-accent-width)) 0 var(--mini-accent),0 16px 36px rgba(0,0,0,.35)}
      .mini.normal,.mini-docked.normal{--mini-accent:var(--ri-signal)}
      .auto .status{color:var(--ri-cyan)}
      .task .status{color:var(--ri-task)}
      .task .route{border-color:rgba(196,167,255,.55);box-shadow:inset 3px 0 var(--ri-task)}
      .task .route{height:auto;min-height:64px}
      .task .response-model b,.compact.task .response-model b{height:auto;min-height:18px;overflow:visible;text-overflow:clip;white-space:normal;overflow-wrap:anywhere;font-size:12px;line-height:1.4}
      .route-stage{display:inline-block;max-width:100%;vertical-align:top}
      .task .mini-route-value{white-space:normal;overflow-wrap:anywhere;text-overflow:clip}
      .mini.task,.mini-docked.task{--mini-accent:var(--ri-task)}
      .auto .route{border-color:rgba(117,197,216,.5);box-shadow:inset 3px 0 var(--ri-cyan)}
      .mini.auto,.mini-docked.auto{--mini-accent:var(--ri-cyan)}
      .neutral .status{color:var(--ri-text)}
      .neutral .route{border-color:rgba(243,245,236,.5);box-shadow:inset 3px 0 var(--ri-text)}
      .mini.neutral,.mini-docked.neutral{--mini-accent:var(--ri-text)}
      .mini.danger,.mini-docked.danger{--mini-accent:var(--ri-danger)}
      .mini{width:148px;max-width:calc(100vw - 8px)}
      .mini-hit{display:grid;width:100%;padding:0;border:0;background:var(--ri-bg);color:inherit;text-align:center;cursor:pointer;font:inherit}
      .mini-hit:hover{background:var(--ri-hover)}
      .mini-hit:focus-visible{outline:2px solid var(--ri-signal);outline-offset:-3px}
      .mini-dock-hit,.mini-undock-hit{position:absolute;z-index:1;padding:0;border:0;appearance:none;background:transparent;cursor:pointer}
      .mini-dock-hit{top:-1px;bottom:-1px;left:calc(-1px - var(--mini-accent-width));width:calc(var(--mini-accent-width) + var(--mini-edge-width))}
      .mini-dock-hit:focus-visible,.mini-undock-hit:focus-visible{outline:2px solid var(--mini-accent);outline-offset:-2px}
      .mini-value{display:block;min-width:0;overflow:hidden;padding:9px 11px;color:var(--ri-cyan);font:var(--type-control)/1.2 "Cascadia Mono",monospace;text-overflow:ellipsis;white-space:nowrap}
      .mini-divider{height:1px;margin:0 10px;background:var(--ri-line-strong)}
      .mini-docked{width:var(--mini-edge-width);height:68px;max-width:none}
      .mini-undock-hit{top:-1px;right:0;bottom:-1px;left:calc(-1px - var(--mini-accent-width))}
      @media(max-width:560px){.mini,.mini-docked{right:0;bottom:66px}.mini{max-width:calc(100vw - 8px)}}
    </style>
    `;
  const overlayLanguage = language === 'zh' ? 'zh-CN' : 'en';
  const compactOverlay = `${styles}<section class="probe compact ${copy.tone}" lang="${overlayLanguage}"><button id="expand" class="compact-hit" type="button" aria-label="${escapeHtml(t(language, 'overlay.expand'))}"><div class="route"><div class="model"><small>${escapeHtml(requestedLabel)}</small><b>${escapeHtml(requestedModel)}</b></div><div class="arrow">→</div><div class="model response-model"><small>${escapeHtml(routeLabel)}</small><b>${routeModelMarkup}</b></div></div><div class="compact-pow"><span>${escapeHtml(t(language, 'pow.inline'))}</span><code>${escapeHtml(powRaw)}</code><span class="pow-divider">|</span><code>${escapeHtml(powDecimal)}</code></div></button></section>`;
  const miniOverlay = `${styles}<section class="probe mini ${copy.tone}" lang="${overlayLanguage}"><button id="mini-dock" class="mini-dock-hit" type="button" aria-label="${escapeHtml(t(language, 'overlay.dock'))}"></button><button id="expand" class="mini-hit" type="button" aria-label="${escapeHtml(t(language, 'overlay.expand'))}"><code class="mini-value mini-route-value">${escapeHtml(routeModel)}</code><span class="mini-divider" aria-hidden="true"></span><code class="mini-value">${escapeHtml(powDecimal)}</code></button></section>`;
  const dockedOverlay = `${styles}<section class="probe mini-docked ${copy.tone}" lang="${overlayLanguage}"><button id="mini-undock" class="mini-undock-hit" type="button" aria-label="${escapeHtml(t(language, 'overlay.undock'))}"></button></section>`;
  const fullOverlay = `${styles}
    <section class="probe ${copy.tone}" lang="${overlayLanguage}">
      <header class="head">
        <div class="brand"><span class="radar"></span><div class="brand-copy"><div class="brand-line"><span class="title">Route Inspector</span><a class="author" href="${AUTHOR_LINK}" target="_blank" rel="noopener noreferrer">${AUTHOR_TEXT}</a></div></div></div>
        <div class="head-tools">${statusMarkup}<button id="compact" class="icon-button" data-tooltip="${escapeHtml(t(language, 'overlay.compact'))}" aria-label="${escapeHtml(t(language, 'overlay.compact'))}"><span class="mode-icon compact-icon" aria-hidden="true"></span></button><button id="mini" class="icon-button" data-tooltip="${escapeHtml(t(language, 'overlay.mini'))}" aria-label="${escapeHtml(t(language, 'overlay.mini'))}"><span class="mode-icon mini-icon" aria-hidden="true"></span></button></div>
      </header>
      <div class="body">
        <div class="modes"><button id="mode-live" class="${mode === 'live' ? 'active' : ''}">${escapeHtml(t(language, 'mode.live'))}</button><button id="mode-reload" class="${mode === 'reload' ? 'active' : ''}">${escapeHtml(t(language, 'mode.reload'))}</button></div>
        <p class="hint">${escapeHtml(hint)}</p>
        <div class="route"><div class="model"><small>${escapeHtml(requestedLabel)}</small><b>${escapeHtml(requestedModel)}</b></div><div class="arrow">→</div><div class="model response-model"><small>${escapeHtml(routeLabel)}</small><b>${routeModelMarkup}</b></div></div>
        <div class="meta">
          <span>${escapeHtml(t(language, 'field.mode'))}</span><code>${escapeHtml(modeLabel(mode, language))}</code>
          ${sourceRows}
          <span>${escapeHtml(t(language, 'field.label'))}</span><code>${escapeHtml(labelValue(turn, language))}</code>
          <span>${escapeHtml(t(language, 'field.labelSource'))}</span><code>${escapeHtml(labelSource(turn, language))}</code>
          <span>${escapeHtml(t(language, 'field.adapter'))}</span><code>${escapeHtml(turn?.sources.join('+') ?? null)}</code>
        </div>
        <div class="full-pow"><span>${escapeHtml(t(language, 'pow.inline'))}</span><code>${escapeHtml(powInline)}</code></div>
        <div class="actions">
          <button id="dashboard">${escapeHtml(t(language, 'button.dashboard'))}</button>
          <button id="hide" class="hide">${escapeHtml(t(language, 'overlay.hide'))}</button>
          <button id="theme-toggle" class="theme-icon" type="button" disabled>☀</button>
        </div>
      </div>
    </section>`;
  root.innerHTML = overlayMode === 'docked' ? dockedOverlay : overlayMode === 'mini' ? miniOverlay : overlayMode === 'compact' ? compactOverlay : fullOverlay;
  const themeToggle = root.querySelector<HTMLButtonElement>('#theme-toggle');
  paintThemeToggle(themeToggle, state.settings);
  themeToggle?.addEventListener('click', () => void updateSettings({ theme: state?.settings.theme === 'light' ? 'dark' : 'light' }));
  root.getElementById('mode-live')?.addEventListener('click', () => void updateSettings({ captureMode: 'live' }));
  root.getElementById('mode-reload')?.addEventListener('click', () => void updateSettings({ captureMode: 'reload' }));
  root.getElementById('compact')?.addEventListener('click', () => void updateSettings({ overlayMode: 'compact', overlayMinimized: true, captureMode: 'live' }));
  root.getElementById('mini')?.addEventListener('click', () => void updateSettings({ overlayMode: 'mini', overlayMinimized: true, captureMode: 'live' }));
  root.getElementById('mini-dock')?.addEventListener('click', () => void updateSettings({ overlayMode: 'docked', overlayMinimized: true }));
  root.getElementById('mini-undock')?.addEventListener('click', () => void updateSettings({ overlayMode: 'mini', overlayMinimized: true }));
  root.getElementById('expand')?.addEventListener('click', () => void updateSettings({ overlayMode: 'full', overlayMinimized: false }));
  root.getElementById('hide')?.addEventListener('click', () => void updateSettings({ overlayEnabled: false }));
  root.getElementById('dashboard')?.addEventListener('click', () => {
    void runAction({ type: 'route:open-dashboard' });
  });
}

window.addEventListener('message', (event: MessageEvent<unknown>) => {
  if (runtimeDisconnected) return;
  if (event.source === window && event.origin === location.origin &&
    (event.data as { source?: string } | null)?.source === 'chatgpt-route-inspector-context') {
    const next = normalizeCaptureContext((event.data as { context?: unknown }).context);
    if (!next || new URL(next.pageUrl).origin !== location.origin || !newerContext(captureContext ?? undefined, next)) return;
    if (captureContext?.id !== next.id) seenDomRoutes.clear();
    captureContext = next;
    trackDomNodes();
    render();
    scheduleReloadDomScan();
    pendingContext = next;
    void syncContext();
    return;
  }
  if (event.source === window && event.origin === location.origin &&
    (event.data as { source?: string } | null)?.source === 'chatgpt-route-inspector-control-request') {
    publishCaptureControl();
    return;
  }
  if (event.source !== window || event.origin !== location.origin || !isPageBridgeEnvelope(event.data)) return;
  if (state?.settings.autoCaptureEnabled === false ||
    ownTabId === null && waitingObservations >= MAX_STARTUP_OBSERVATIONS) return;
  const envelope = event.data;
  const generation = captureGeneration;
  waitingObservations++;
  void stateReady.then(async () => {
    if (runtimeDisconnected || generation !== captureGeneration || !state?.settings.autoCaptureEnabled || ownTabId === null) return;
    if ('pow' in envelope) {
      const response = await sendToRuntime({
        type: 'pow:observation',
        observation: envelope.pow
      });
      if (response.ok && response.state) acceptState(response.state);
      return;
    }
    const response = await sendToRuntime({
      type: 'route:observation',
      observation: envelope.observation
    });
    if (response.ok && response.state) acceptState(response.state);
  }).catch(() => undefined).finally(() => { waitingObservations--; });
});

chrome.runtime.onMessage.addListener((message: unknown, _sender: unknown, sendResponse?: (response: RuntimeResponse) => void) => {
  if (!message || typeof message !== 'object') return;
  const record = message as Record<string, unknown>;
  if (record.type === 'route:bridge-ping') {
    sendResponse?.({ ok: true });
    return;
  }
  if (record.type !== 'route:state-changed' || !record.state) return;
  const next = record.state as InspectorState;
  acceptState(next);
});

const domObserver = new MutationObserver(() => {
  if (captureContext?.reloadEligible || state?.settings.autoCaptureEnabled === false) trackDomNodes();
  if (state?.settings.overlayEnabled && !host?.isConnected) render();
  scheduleReloadDomScan();
});
function observeDocument(): void {
  if (!document.documentElement) return;
  trackDomNodes();
  domObserver.observe(document.documentElement, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['data-message-model-slug', 'data-message-id']
  });
  scheduleReloadDomScan();
}

if (document.documentElement) observeDocument();
else document.addEventListener('DOMContentLoaded', observeDocument, { once: true });

void stateReady;
window.postMessage({ source: 'chatgpt-route-inspector-context-request' }, location.origin);
