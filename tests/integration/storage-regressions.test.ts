import { afterEach, expect, it, vi } from 'vitest';
import type { RouteObservation } from '../../src/core/types';

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });
let seed = 0x501005;
const cases = Array.from({ length: 8 }, (_, i) => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
  return { n: seed, id: 's-' + seed.toString(36), i };
});
function disk() {
  const data: Record<string, unknown> = {};
  const get = vi.fn(async () => structuredClone(data));
  const set = vi.fn(async (next: object) => { Object.assign(data, structuredClone(next)); });
  vi.stubGlobal('chrome', { i18n: { getUILanguage: () => 'en' }, storage: { local: { get, set } } });
  return { get, set };
}
function observation(id: string, n: number): RouteObservation {
  return { captureId: id, source: 'page_fetch', captureMode: 'live', phase: 'completed', tabId: 1,
    resolvedModelSlug: id, observedAt: new Date(1600000000000 + n).toISOString() };
}

it.each([[undefined, 'dark'], ['light', 'light'], ['invalid', 'dark']])(
  'loads the stored theme %s as %s', async (theme, expected) => {
    const db = disk();
    await db.set({ chatgptRouteInspectorStateV1: { settings: { theme } } });
    const storage = await import('../../src/background/storage');
    expect((await storage.readState()).settings).toMatchObject({ theme: expected });
  }
);

// M45 275d8d1
it.each(cases)('M45 queued pauses precede a mixed burst of route and PoW writes $n', async ({ id, n }) => {
  disk();
  const s = await import('../../src/background/storage');
  const obs = observation(id, n);
  const pause = s.mutateState(x => ({ ...x, settings: { ...x.settings, autoCaptureEnabled: false } }));
  const writes = Array.from({ length: 2 + n % 5 }, (_, i) => i % 2
    ? s.storePowObservation({ rawHex: n.toString(16), observedAt: obs.observedAt })
    : s.storeObservation({ ...obs, captureId: id + i }));
  await Promise.all([pause, ...writes]);
  expect(await s.readState()).toMatchObject({ turns: [], powReadings: [] });
  await s.mutateState(x => ({ ...x, settings: { ...x.settings, autoCaptureEnabled: true } }));
  expect((await s.storeObservation(obs)).turns).toHaveLength(1);
});

// M46 4e2d010
it.each(cases)('M46 request-only bursts of length $n never claim a successful response parse', async ({ id, n }) => {
  disk();
  const s = await import('../../src/background/storage');
  const obs = observation(id, n);
  for (let i = 0; i < 1 + n % 7; i++) await s.storeObservation({ ...obs, captureId: id + i, phase: 'requested', resolvedModelSlug: null });
  expect((await s.readState()).parserHealth.lastSuccessAt).toBeNull();
  expect((await s.storeObservation(obs)).parserHealth.lastSuccessAt).toBe(obs.observedAt);
});

// M47 4e2d010
it.each(cases)('M47 duplicate failures for the same capture $id count once', async ({ id, n }) => {
  disk();
  const s = await import('../../src/background/storage');
  const obs = { ...observation(id, n), phase: 'failed' as const, resolvedModelSlug: null };
  for (let i = 0; i < 2 + n % 7; i++) await s.storeObservation(obs);
  expect((await s.readState()).parserHealth.consecutiveFailures).toBe(1);
});

// M48 4e2d010
it.each(cases)('M48 accepted writes advance durable revisions and read storage once per worker lifetime $n', async ({ id, n }) => {
  const db = disk();
  const s = await import('../../src/background/storage');
  const size = 2 + n % 7;
  const results = await Promise.all(Array.from({ length: size }, (_, i) => s.storeObservation(observation(id + i, n + i))));
  expect(results.map(row => row.revision)).toEqual(Array.from({ length: size }, (_, i) => i + 1));
  expect(db.get).toHaveBeenCalledTimes(1);
  vi.resetModules();
  expect((await (await import('../../src/background/storage')).readState()).revision).toBe(size);
});

// M49 4e2d010
it.each(cases)('M49 a failed write cannot publish its revision and the next write recovers $n', async ({ id, n }) => {
  const db = disk();
  const s = await import('../../src/background/storage');
  const obs = observation(id, n);
  await s.storeObservation(obs);
  db.set.mockRejectedValueOnce(new Error(id));
  await expect(s.storeObservation({ ...obs, captureId: 'lost-' + id })).rejects.toThrow(id);
  expect((await s.readState()).turns.map(t => t.captureId)).toEqual([id]);
  const next = await s.storeObservation({ ...obs, captureId: 'kept-' + id });
  expect(next.revision).toBe(2);
  expect(next.turns.map(t => t.captureId).sort()).toEqual([id, 'kept-' + id].sort());
});
