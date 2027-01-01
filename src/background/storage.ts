import { DEFAULT_SETTINGS, normalizeOverlayMode, type InspectorState, type PowObservation, type RouteObservation } from '../core/types';
import { browserUiLanguage, normalizeUiLanguage } from '../core/language';
import { migrateStoredTurn } from '../core/migration';
import { normalizePowObservation, upsertPowReading } from '../core/pow';
import { newestCaptureFirst, upsertTurn } from '../core/turns';
import { newerContext, normalizeCaptureContext } from '../core/capture-context';
import type { CaptureContext } from '../core/types';
import { normalizeFieldInventory, type FieldInventorySnapshot } from '../core/field-inventory';
import {
  findLiveResult, indexLiveResults, liveResultOf, liveResultsFromTurns, normalizeLiveResults, upsertLiveResult,
  type LiveResultIndex, type LiveRouteResult
} from '../core/live-results';
import type { RouteTurn } from '../core/types';

const STORAGE_KEY = 'chatgptRouteInspectorStateV1';
/** Live verdicts per answer, kept apart from the record history and its retention limit. */
const LIVE_RESULTS_KEY = 'routeInspectorLiveResultsV1';
let queue = Promise.resolve();
let cached: Promise<InspectorState> | null = null;
let liveCached: LiveRouteResult[] | null = null;
/** The stored list as read together with the state; undefined until then, null when absent. */
let liveStored: unknown;

/** A list change made inside a state mutation; written in the same storage call as the state. */
let pendingLive: LiveRouteResult[] | null = null;

/** Read inside the state queue. A first run seeds the list from live records already in history. */
function liveResults(state: InspectorState): LiveRouteResult[] {
  if (liveCached) return liveCached;
  if (Array.isArray(liveStored)) {
    liveCached = normalizeLiveResults(liveStored);
    return liveCached;
  }
  pendingLive ??= liveResultsFromTurns(state.turns);
  return pendingLive;
}

function withLiveResult(turn: RouteTurn, index: LiveResultIndex): RouteTurn {
  const liveResult = findLiveResult(index, turn);
  if (!liveResult || JSON.stringify(liveResult) === JSON.stringify(turn.liveResult)) return turn;
  return { ...turn, liveResult };
}

export function defaultState(): InspectorState {
  return {
    revision: 0,
    turns: [],
    powReadings: [],
    settings: { ...DEFAULT_SETTINGS, uiLanguage: browserUiLanguage() },
    parserHealth: { lastSuccessAt: null, lastFailureAt: null, consecutiveFailures: 0 }
  };
}

async function loadState(): Promise<InspectorState> {
  const stored = await chrome.storage.local.get([STORAGE_KEY, LIVE_RESULTS_KEY]);
  liveStored = stored[LIVE_RESULTS_KEY] ?? null;
  liveCached = null;
  const candidate = stored[STORAGE_KEY] as Partial<InspectorState> | undefined;
  if (!candidate) return defaultState();
  const turns = Array.isArray(candidate.turns)
    ? candidate.turns.map(migrateStoredTurn).filter((turn): turn is NonNullable<typeof turn> => turn !== null)
    : [];
  const powReadings = Array.isArray(candidate.powReadings)
    ? candidate.powReadings
      .map(normalizePowObservation)
      .filter((reading): reading is NonNullable<typeof reading> => reading !== null)
    : [];
  const captureMode = candidate.settings?.captureMode === 'reload' ? 'reload' : 'live';
  const uiLanguage = normalizeUiLanguage(candidate.settings?.uiLanguage) ?? browserUiLanguage();
  const overlayMode = normalizeOverlayMode(candidate.settings?.overlayMode, candidate.settings?.overlayMinimized);
  return {
    revision: Number.isSafeInteger(candidate.revision) && (candidate.revision ?? 0) >= 0 ? candidate.revision! : 0,
    ...(candidate.clearedAt ? { clearedAt: candidate.clearedAt } : {}),
    turns: turns.sort(newestCaptureFirst),
    captureContexts: Object.fromEntries(Object.entries(candidate.captureContexts ?? {}).flatMap(([tab, value]) => {
      const context = normalizeCaptureContext(value);
      return context && /^\d+$/.test(tab) ? [[tab, context]] : [];
    })),
    powReadings,
    settings: {
      ...DEFAULT_SETTINGS,
      ...candidate.settings,
      captureMode,
      uiLanguage,
      theme: candidate.settings?.theme === 'light' ? 'light' : DEFAULT_SETTINGS.theme,
      overlayMode,
      overlayMinimized: overlayMode !== 'full'
    },
    parserHealth: candidate.parserHealth ?? { lastSuccessAt: null, lastFailureAt: null, consecutiveFailures: 0 }
  };
}

function currentState(): Promise<InspectorState> {
  cached ??= loadState().catch((error: unknown) => { cached = null; throw error; });
  return cached;
}

export async function readState(): Promise<InspectorState> {
  await queue;
  return currentState();
}

export function clearState(): Promise<InspectorState> {
  return mutateState((current) => {
    pendingLive = [];
    return {
      ...defaultState(), settings: current.settings, captureContexts: current.captureContexts ?? {}, clearedAt: new Date().toISOString()
    };
  });
}

/** Test and diagnosis access to the live verdict list. */
export async function readLiveResults(): Promise<LiveRouteResult[]> {
  await queue;
  return liveResults(await currentState());
}

export function storeCaptureContext(tabId: number, context: CaptureContext): Promise<InspectorState> {
  return mutateState((state) => {
    if (!newerContext(state.captureContexts?.[tabId], context)) return state;
    return { ...state, captureContexts: { ...state.captureContexts, [tabId]: context } };
  });
}

export function invalidateCaptureContext(tabId: number, expectedId: string | undefined): Promise<InspectorState> {
  return mutateState((state) => {
    const context = state.captureContexts?.[tabId];
    if (!expectedId || !context || context.invalidated || context.id !== expectedId) return state;
    // Retain document identity to reject delayed handshakes, including after worker restart.
    return { ...state, captureContexts: { ...state.captureContexts, [tabId]: { ...context, invalidated: true } } };
  });
}

export function storePowObservation(observation: PowObservation): Promise<InspectorState> {
  return mutateState((state) => !state.settings.autoCaptureEnabled || isCleared(state, observation.startedAt ?? observation.observedAt) ? state : ({
    ...state,
    powReadings: upsertPowReading(state.powReadings, observation)
  }));
}

export function mutateState(mutator: (state: InspectorState) => InspectorState | Promise<InspectorState>): Promise<InspectorState> {
  const operation = queue.then(async () => {
    const current = await currentState();
    pendingLive = null;
    try {
      const updated = await mutator(current);
      if (updated === current) return current;
      const next = { ...updated, revision: (current.revision ?? 0) + 1 };
      // The mutator may have set pendingLive; TypeScript cannot see that assignment.
      const live = pendingLive as LiveRouteResult[] | null;
      const writes: Record<string, unknown> = { [STORAGE_KEY]: next };
      if (live) writes[LIVE_RESULTS_KEY] = live;
      await chrome.storage.local.set(writes);
      if (live) liveCached = live;
      cached = Promise.resolve(next);
      return next;
    } finally {
      pendingLive = null;
    }
  });
  queue = operation.then(() => undefined, () => undefined);
  return operation;
}

export function storeObservation(observation: RouteObservation): Promise<InspectorState> {
  return mutateState((state) => {
    if (!state.settings.autoCaptureEnabled || isCleared(state, observation.startedAt ?? observation.observedAt)) return state;
    let turns = upsertTurn(state.turns, observation).slice(0, state.settings.retentionLimit);
    const before = liveResults(state);
    let results = before;
    if (observation.captureMode === 'live') {
      for (const turn of turns) {
        if (turn.captureMode !== 'live' || turn.captureId !== observation.captureId) continue;
        const result = liveResultOf(turn);
        if (result) results = upsertLiveResult(results, result);
      }
      if (results !== before) pendingLive = results;
    }
    // Link every reload record of an answer that was captured live, in either order of arrival.
    if (results !== before || observation.captureMode === 'reload') {
      const index = indexLiveResults(results);
      turns = turns.map((turn) => turn.captureMode === 'reload' ? withLiveResult(turn, index) : turn);
    }
    const previous = state.turns.find((turn) => turn.captureId === observation.captureId &&
      turn.tabId === (observation.tabId ?? null) && turn.captureMode === observation.captureMode &&
      turn.captureContextId === observation.captureContextId);
    const stale = previous && Date.parse(observation.observedAt) < Date.parse(previous.observedAt);
    const failed = observation.phase === 'failed' && previous?.phase !== 'failed';
    const successful = observation.phase !== 'requested' && observation.phase !== 'failed' && Boolean(
      observation.responseModelSlug || observation.resolvedModelSlug || observation.serverModelSlug || observation.domModelSlug
    );
    return {
      ...state,
      turns,
      parserHealth: stale ? state.parserHealth : failed
        ? { lastSuccessAt: state.parserHealth.lastSuccessAt, lastFailureAt: observation.observedAt, consecutiveFailures: state.parserHealth.consecutiveFailures + 1 }
        : successful ? { lastSuccessAt: observation.observedAt, lastFailureAt: state.parserHealth.lastFailureAt, consecutiveFailures: 0 }
        : state.parserHealth
    };
  });
}

function isCleared(state: InspectorState, startedAt: string): boolean {
  return Boolean(state.clearedAt && Date.parse(startedAt) <= Date.parse(state.clearedAt));
}

/**
 * Field inventories live under their own keys, written once per finished capture, so the main
 * state that every observation rewrites stays small. An index tracks them for pruning.
 */
const RAW_PREFIX = 'routeInspectorRawV1:';
const RAW_INDEX_KEY = 'routeInspectorRawIndexV1';
const RAW_BUDGET_BYTES = 8 * 1024 * 1024;
let rawQueue = Promise.resolve();

function rawKey(captureId: string): string { return `${RAW_PREFIX}${captureId}`; }

async function rawIndex(): Promise<string[]> {
  const stored = await chrome.storage.local.get(RAW_INDEX_KEY);
  const index = stored[RAW_INDEX_KEY];
  return Array.isArray(index) ? index.filter((item): item is string => typeof item === 'string') : [];
}

function queueRaw<T>(operation: () => Promise<T>): Promise<T> {
  const result = rawQueue.then(operation);
  rawQueue = result.then(() => undefined, () => undefined);
  return result;
}

/** Stores an inventory for a record that exists, then drops inventories whose records are gone. */
export function storeRawFields(captureId: string, rawFields: FieldInventorySnapshot, liveCaptureIds: string[]): Promise<void> {
  return queueRaw(async () => {
    const keep = new Set(liveCaptureIds);
    const index = (await rawIndex()).filter((id) => id !== captureId);
    const stale = index.filter((id) => !keep.has(id));
    let kept = index.filter((id) => keep.has(id));
    if (stale.length) await chrome.storage.local.remove(stale.map(rawKey));
    await chrome.storage.local.set({ [rawKey(captureId)]: rawFields, [RAW_INDEX_KEY]: [captureId, ...kept] });
    // Stay well inside the extension's storage quota: the oldest inventories go first.
    const getBytes = chrome.storage.local.getBytesInUse as ((keys: null) => Promise<number>) | undefined;
    while (kept.length && getBytes && await getBytes.call(chrome.storage.local, null) > RAW_BUDGET_BYTES) {
      const oldest = kept.at(-1)!;
      kept = kept.slice(0, -1);
      await chrome.storage.local.remove(rawKey(oldest));
      await chrome.storage.local.set({ [RAW_INDEX_KEY]: [captureId, ...kept] });
    }
  });
}

export function readRawFields(captureIds: string[]): Promise<Record<string, FieldInventorySnapshot>> {
  return queueRaw(async () => {
    const keys = captureIds.slice(0, 500).map(rawKey);
    const stored = keys.length ? await chrome.storage.local.get(keys) : {};
    const result: Record<string, FieldInventorySnapshot> = {};
    for (const id of captureIds) {
      const value = normalizeFieldInventory(stored[rawKey(id)]);
      if (value) result[id] = value;
    }
    return result;
  });
}

export function clearRawFields(): Promise<void> {
  return queueRaw(async () => {
    const index = await rawIndex();
    if (index.length) await chrome.storage.local.remove([...index.map(rawKey), RAW_INDEX_KEY]);
  });
}
