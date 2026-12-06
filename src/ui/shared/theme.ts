import type { InspectorState } from '../../core/types';
import { send } from './client';
import { t } from './i18n';

export function applyTheme({ theme, uiLanguage }: InspectorState['settings']): void {
  document.documentElement.dataset.routeTheme = theme;
  paintThemeToggle(document.querySelector<HTMLButtonElement>('#theme-toggle'), { theme, uiLanguage });
}

export function paintThemeToggle(button: HTMLButtonElement | null, { theme, uiLanguage }: Pick<InspectorState['settings'], 'theme' | 'uiLanguage'>): void {
  if (!button) return;
  const label = t(uiLanguage, theme === 'light' ? 'theme.dark' : 'theme.light');
  button.setAttribute('aria-label', label);
  if (button.hasAttribute('data-tooltip')) button.dataset.tooltip = label;
  else button.title = label;
  button.textContent = button.classList.contains('theme-icon') ? (theme === 'light' ? '☾' : '☀') : label;
  button.disabled = false;
}

export function bindThemeToggle(render: (state: InspectorState) => void): void {
  const button = document.querySelector<HTMLButtonElement>('#theme-toggle');
  button?.addEventListener('click', async () => {
    const theme = document.documentElement.dataset.routeTheme === 'light' ? 'dark' : 'light';
    const response = await send({ type: 'route:update-settings', settings: { theme } });
    if (response.ok && response.state) render(response.state);
  });
}
