import type { InspectorState } from '../../core/types';
import { getState, send, subscribe } from '../shared/client';
import { applyStaticTranslations, bindLanguageSwitch } from '../shared/i18n';
import { applyTheme } from '../shared/theme';

let state: InspectorState;

function render(next: InspectorState): void {
  state = next;
  applyStaticTranslations(state.settings.uiLanguage);
  applyTheme(state.settings);
}

bindLanguageSwitch(async (uiLanguage) => {
  if (state?.settings.uiLanguage === uiLanguage) return;
  const response = await send({ type: 'route:update-settings', settings: { uiLanguage } });
  if (response.state) render(response.state);
});
document.querySelector('#dashboard')?.addEventListener('click', () => void chrome.tabs.create({ url: chrome.runtime.getURL('ui/dashboard/index.html') }));
document.querySelector('#options')?.addEventListener('click', () => void chrome.runtime.openOptionsPage());

void getState().then((initial) => {
  render(initial);
  subscribe(render);
});
