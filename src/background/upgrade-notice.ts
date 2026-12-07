import { UPGRADE_NOTICE_URL } from '../shared/upgrade-notice';
export { UPGRADE_NOTICE_URL } from '../shared/upgrade-notice';
/** The version whose notice was last opened, so one upgrade opens it once. */
export const UPGRADE_NOTICE_KEY = 'routeInspectorNoticeShownVersion';

const VERSION = /^\d+(?:\.\d+){0,3}$/;

/** Every update to a higher version announces; reinstalls of the same version and downgrades do not. */
export function isNoticeUpgrade(current: string, details: chrome.runtime.InstalledDetails): boolean {
  if (details.reason !== 'update' || !details.previousVersion || !VERSION.test(details.previousVersion) || !VERSION.test(current)) return false;
  const previous = details.previousVersion.split('.').map(Number);
  const next = current.split('.').map(Number);
  for (let index = 0; index < 4; index++) {
    const before = previous[index] ?? 0;
    const after = next[index] ?? 0;
    if (before !== after) return before < after;
  }
  return false;
}

let opening: Promise<void> | null = null;

/** This local marker intentionally lives outside clearable route history. */
export async function handleInstallation(details: chrome.runtime.InstalledDetails): Promise<void> {
  const current = chrome.runtime.getManifest().version;
  if (details.reason === 'install') {
    await chrome.tabs.create({ url: chrome.runtime.getURL('ui/onboarding/index.html') });
  } else if (!isNoticeUpgrade(current, details)) return;
  if (opening) return opening;
  opening = (async () => {
    const stored = await chrome.storage.local.get(UPGRADE_NOTICE_KEY);
    if (stored[UPGRADE_NOTICE_KEY] === current) return;
    await chrome.tabs.create({ url: UPGRADE_NOTICE_URL, active: true });
    await chrome.storage.local.set({ [UPGRADE_NOTICE_KEY]: current });
  })();
  try { await opening; }
  finally { opening = null; }
}
