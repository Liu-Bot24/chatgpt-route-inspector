import { afterEach, expect, it, vi } from 'vitest';
import { handleInstallation, isNoticeUpgrade, UPGRADE_NOTICE_KEY, UPGRADE_NOTICE_URL } from '../../src/background/upgrade-notice';

const details = (reason: string, previousVersion?: string) => ({ reason, ...(previousVersion ? { previousVersion } : {}) }) as chrome.runtime.InstalledDetails;
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.resetModules(); });

function setup(version = '1.1.1') {
  const disk: Record<string, unknown> = {};
  const create = vi.fn(async () => ({ id: 1 }));
  const get = vi.fn(async () => structuredClone(disk));
  const set = vi.fn(async (value: object) => { Object.assign(disk, value); });
  vi.stubGlobal('chrome', {
    runtime: { getManifest: () => ({ version }), getURL: (path: string) => `chrome-extension://test/${path}` },
    storage: { local: { get, set } }, tabs: { create }, i18n: { getUILanguage: () => 'en' }
  });
  return { disk, create, get, set };
}

it.each([
  ['1.1.1', '1.1.0'], ['1.1.1', '1.0.9'], ['1.1.0', '1.0.9'], ['1.0.10', '1.0.9'], ['1.2', '1.1.9'], ['2.0.0', '1.9.9.9']
])('announces an update to the higher version current=%s previous=%s', (current, previous) => {
  expect(isNoticeUpgrade(current, details('update', previous))).toBe(true);
});

it.each([
  ['1.1.1', 'update', '1.1.1'], ['1.1.1', 'update', '1.1.1.0'], ['1.1.0', 'update', '1.1.1'],
  ['1.1.1', 'install', '1.1.0'], ['1.1.1', 'chrome_update', '1.1.0'], ['1.1.1', 'shared_module_update', '1.1.0'],
  ['1.1.1', 'update', ''], ['1.1.1', 'update', 'bad']
])('does not announce current=%s reason=%s previous=%s', (current, reason, previous) => {
  expect(isNoticeUpgrade(current, details(reason, previous))).toBe(false);
});

it('opens one notice per version for concurrent events and worker restarts, and again for the next version', async () => {
  const { create, disk } = setup();
  await Promise.all([handleInstallation(details('update', '1.1.0')), handleInstallation(details('update', '1.1.0'))]);
  expect(create).toHaveBeenCalledExactlyOnceWith({ url: UPGRADE_NOTICE_URL, active: true });
  expect(disk[UPGRADE_NOTICE_KEY]).toBe('1.1.1');
  vi.resetModules();
  const restarted = await import('../../src/background/upgrade-notice');
  await restarted.handleInstallation(details('update', '1.1.0'));
  expect(create).toHaveBeenCalledTimes(1);
  const { clearState } = await import('../../src/background/storage');
  await clearState();
  expect(disk[UPGRADE_NOTICE_KEY]).toBe('1.1.1');
  await restarted.handleInstallation(details('update', '1.1.0'));
  expect(create).toHaveBeenCalledTimes(1);

  const next = setup('1.1.2');
  Object.assign(next.disk, disk);
  vi.resetModules();
  const upgraded = await import('../../src/background/upgrade-notice');
  await upgraded.handleInstallation(details('update', '1.1.1'));
  expect(next.create).toHaveBeenCalledExactlyOnceWith({ url: UPGRADE_NOTICE_URL, active: true });
  expect(next.disk[UPGRADE_NOTICE_KEY]).toBe('1.1.2');
});

it('opens onboarding and the notice on a fresh install, and marks the notice shown', async () => {
  const { create, disk } = setup();
  await handleInstallation(details('install'));
  expect(create.mock.calls).toEqual([
    [{ url: 'chrome-extension://test/ui/onboarding/index.html' }],
    [{ url: UPGRADE_NOTICE_URL, active: true }]
  ]);
  expect(disk[UPGRADE_NOTICE_KEY]).toBe('1.1.1');
});

it('same-version development reloads and downgrades do not read storage or open a notice', async () => {
  const { create, get } = setup();
  await handleInstallation(details('update', '1.1.1'));
  await handleInstallation(details('update', '1.2.0'));
  expect(create).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
});

it('does not mark a failed open as shown and permits a retry', async () => {
  const { create, disk } = setup();
  create.mockRejectedValueOnce(new Error('tab unavailable'));
  await expect(handleInstallation(details('update', '1.1.0'))).rejects.toThrow('tab unavailable');
  expect(disk[UPGRADE_NOTICE_KEY]).toBeUndefined();
  await handleInstallation(details('update', '1.1.0'));
  expect(disk[UPGRADE_NOTICE_KEY]).toBe('1.1.1');
});

it('storage read failure does not open a tab or change the seen marker', async () => {
  const { get, create, disk } = setup();
  get.mockRejectedValueOnce(new Error('storage unavailable'));
  await expect(handleInstallation(details('update', '1.1.0'))).rejects.toThrow('storage unavailable');
  expect(create).not.toHaveBeenCalled();
  expect(disk[UPGRADE_NOTICE_KEY]).toBeUndefined();
});
