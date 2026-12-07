import { asRecord } from './value';

/**
 * Every field path seen for one record, with its distinct short values. Text, personal data and
 * credentials keep their path but never their value: answer text, titles, links, search results,
 * memory and attachments are withheld, as are tokens and anything resembling a secret.
 */
export type InventoryValue = string | number | boolean | null;

export interface FieldInventorySnapshot {
  version: 1;
  paths: Record<string, InventoryValue[]>;
  /** Paths and values beyond the limits are counted, never silently lost. */
  droppedPaths: number;
  droppedValues: number;
}

export const WITHHELD = '<withheld>';
export const EMPTY_CONTAINER = '<empty>';

const MAX_PATHS = 1500;
const MAX_VALUES = 6;
const MAX_STRING = 160;
const MAX_PATH_CHARS = 300;
const MAX_ARRAY_ITEMS = 256;
const MAX_DEPTH = 24;
const MAX_NODES = 400_000;
const MAX_BUFFER = 4 * 1024 * 1024;
const MAX_SNAPSHOT_CHARS = 160 * 1024;

const DENY_KEY = /^(parts|text|title|content|query|queries|q|snippet|summary|markdown|fallback_?markdown|code|prompt|email|phone|picture|image|avatar|url|href|link|uri|signature|sig|seed|secret|cookie|password|user_agent|description|caption|alt|display_name|username|first_name|last_name|full_name|address|instructions|about_user_message|about_model_message|topic|topic_id|topic_ids|filename|file_name|mime_type)$|token|proof|auth|turnstile|bearer|credential|session|ip_address|geo|city|country|postal|latitude|longitude/i;
const DENY_PATH = /\.content\.(?!content_type$)|\.parts\b|\.thoughts\b|citations|content_references|search_result|safe_urls|model_dil|user_context|memory|attachments|model_set_context|structured_context|repo_summary|repository|user_profile|custom_instructions|\.author\.name$|client_contextual_info\.(?!app_surface$|app_name$)/i;

function segment(key: string): string {
  if (/^\d+$/.test(key)) return '[]';
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(key)) return '<id>';
  if (key.length >= 16 && /^[A-Za-z0-9_-]+$/.test(key) && (key.match(/\d/g)?.length ?? 0) >= 4) return '<id>';
  return key;
}

function pointerPath(pointer: string): string {
  if (!pointer) return '';
  return pointer.replace(/^\//, '').split('/')
    .map((part) => `.${segment(part.replace(/~1/g, '/').replace(/~0/g, '~'))}`).join('');
}

export class FieldInventory {
  private paths = new Map<string, InventoryValue[]>();
  private droppedPaths = 0;
  private droppedValues = 0;
  private nodes = 0;
  private sse = new Map<string, { buffer: string; previousPath: string }>();

  get size(): number { return this.paths.size; }

  private record(path: string, value: unknown, key: string): void {
    const trimmed = path.length > MAX_PATH_CHARS ? `${path.slice(0, MAX_PATH_CHARS)}…` : path;
    let list = this.paths.get(trimmed);
    if (!list) {
      if (this.paths.size >= MAX_PATHS) { this.droppedPaths += 1; return; }
      list = [];
      this.paths.set(trimmed, list);
    }
    let stored: InventoryValue;
    const scalar = value === null || typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string';
    if (!scalar) stored = EMPTY_CONTAINER;
    else if (value !== null && (DENY_KEY.test(key) || DENY_PATH.test(trimmed))) stored = WITHHELD;
    else if (typeof value === 'string' && value.length > MAX_STRING) stored = WITHHELD;
    else stored = value as InventoryValue;
    if (list.includes(stored)) return;
    if (list.length >= MAX_VALUES) { this.droppedValues += 1; return; }
    list.push(stored);
  }

  /** Records every leaf of a JSON value under `prefix`. */
  walk(value: unknown, prefix: string, key = '', depth = 0): void {
    if (++this.nodes > MAX_NODES) { this.droppedPaths += 1; return; }
    if (depth > MAX_DEPTH) { this.record(`${prefix}…`, EMPTY_CONTAINER, key); return; }
    if (Array.isArray(value)) {
      if (value.length === 0) { this.record(prefix, EMPTY_CONTAINER, key); return; }
      for (const item of value.slice(0, MAX_ARRAY_ITEMS)) this.walk(item, `${prefix}[]`, key, depth + 1);
      if (value.length > MAX_ARRAY_ITEMS) this.droppedValues += value.length - MAX_ARRAY_ITEMS;
      return;
    }
    const object = asRecord(value);
    if (!object) {
      if (value === undefined) return;
      this.record(prefix, value, key);
      return;
    }
    const entries = Object.entries(object);
    if (entries.length === 0) { this.record(prefix, EMPTY_CONTAINER, key); return; }
    for (const [childKey, child] of entries) this.walk(child, `${prefix}.${segment(childKey)}`, childKey, depth + 1);
  }

  /** Splits server-sent events itself; never throws and keeps no answer text. */
  pushSse(text: string, prefix: string): void {
    let state = this.sse.get(prefix);
    if (!state) { state = { buffer: '', previousPath: '' }; this.sse.set(prefix, state); }
    state.buffer += text;
    const blocks = state.buffer.split(/\r?\n\r?\n/);
    state.buffer = blocks.pop() ?? '';
    if (state.buffer.length > MAX_BUFFER) { state.buffer = ''; this.droppedValues += 1; }
    for (const block of blocks) this.sseBlock(block, prefix, state);
  }

  finishSse(prefix: string): void {
    const state = this.sse.get(prefix);
    if (!state) return;
    if (state.buffer.trim()) this.sseBlock(state.buffer, prefix, state);
    state.buffer = '';
  }

  private sseBlock(block: string, prefix: string, state: { previousPath: string }): void {
    let name = 'message';
    const data: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) name = line.slice(6).trim();
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (!data.length) return;
    const raw = data.join('\n');
    const base = `${prefix}:${name}`;
    if (raw === '[DONE]') { this.record(`${base}[DONE]`, true, ''); return; }
    let parsed: unknown;
    try { parsed = JSON.parse(raw) as unknown; } catch { this.record(`${base}(unparsed)`, WITHHELD, ''); return; }
    try { this.event(parsed, base, name, state); } catch { this.droppedValues += 1; }
  }

  private event(value: unknown, base: string, name: string, state: { previousPath: string }): void {
    const object = asRecord(value);
    if (!object) { this.walk(value, base); return; }
    const keys = Object.keys(object);
    const deltaShape = name === 'delta' || typeof object.p === 'string' ||
      ('v' in object && keys.every((key) => ['p', 'o', 'v', 'c'].includes(key)));
    if (!deltaShape) {
      const type = typeof object.type === 'string' && object.type.length <= 64 ? `[${object.type}]` : '';
      this.walk(object, `${base}${type}`);
      return;
    }
    const pointer = typeof object.p === 'string' ? object.p : state.previousPath;
    state.previousPath = pointer;
    this.delta(object, base, pointer, 0);
  }

  private delta(object: Record<string, unknown>, base: string, pointer: string, depth: number): void {
    if (depth > 4) return;
    const path = `${base}${pointerPath(pointer)}`;
    if (object.o === 'patch' && Array.isArray(object.v)) {
      for (const entry of object.v.slice(0, MAX_ARRAY_ITEMS)) {
        const child = asRecord(entry);
        if (child) this.delta(child, base, `${pointer}${typeof child.p === 'string' ? child.p : ''}`, depth + 1);
      }
      return;
    }
    if (!('v' in object)) return;
    const key = pointer.split('/').pop() ?? '';
    const type = asRecord(object.v)?.type;
    const tag = pointer === '' && typeof type === 'string' && type.length <= 64 ? `[${type}]` : '';
    this.walk(object.v, `${path}${tag}`, key);
  }

  snapshot(): FieldInventorySnapshot {
    const paths: Record<string, InventoryValue[]> = {};
    for (const [path, values] of [...this.paths.entries()].sort(([a], [b]) => a.localeCompare(b))) paths[path] = [...values];
    return fitSnapshot({ version: 1, paths, droppedPaths: this.droppedPaths, droppedValues: this.droppedValues });
  }
}

/** Keeps a snapshot within a storage budget by trimming values, then paths, and counting both. */
function fitSnapshot(snapshot: FieldInventorySnapshot): FieldInventorySnapshot {
  if (JSON.stringify(snapshot).length <= MAX_SNAPSHOT_CHARS) return snapshot;
  for (const [path, values] of Object.entries(snapshot.paths)) {
    if (values.length > 1) { snapshot.droppedValues += values.length - 1; snapshot.paths[path] = values.slice(0, 1); }
  }
  const keys = Object.keys(snapshot.paths);
  while (keys.length && JSON.stringify(snapshot).length > MAX_SNAPSHOT_CHARS) {
    delete snapshot.paths[keys.pop()!];
    snapshot.droppedPaths += 1;
  }
  return snapshot;
}

function idOf(value: unknown): string | null {
  if (typeof value === 'string') return value;
  const id = asRecord(value)?.id;
  return typeof id === 'string' ? id : null;
}

/**
 * Inventory of a conversation readback: the conversation itself and the messages of its current
 * turn. Older records key nodes in `mapping`; newer ones list them flat in `messages`.
 */
export function conversationRecordInventory(value: unknown): FieldInventorySnapshot | null {
  const root = asRecord(value);
  const mapping = asRecord(root?.mapping);
  const messages = Array.isArray(root?.messages) ? root.messages : null;
  if (!root || (!mapping && !messages)) return null;
  const nodes = new Map<string, { message: Record<string, unknown> | null; parent: string | null; index?: number }>();
  const ordered: Array<Record<string, unknown>> = [];
  if (mapping) {
    for (const [key, raw] of Object.entries(mapping)) {
      const node = asRecord(raw);
      nodes.set(key, { message: asRecord(node?.message), parent: idOf(node?.parent) });
    }
  } else {
    for (const raw of messages!) {
      const message = asRecord(raw);
      const id = idOf(message?.id);
      if (!message) continue;
      if (id) nodes.set(id, { message, parent: idOf(message.parent_id) ?? idOf(asRecord(message.metadata)?.parent_id), index: ordered.length });
      ordered.push(message);
    }
  }
  const inventory = new FieldInventory();
  const container = mapping ? 'mapping' : 'messages';
  for (const [key, child] of Object.entries(root)) {
    if (key !== container) inventory.walk(child, `conversation.${segment(key)}`, key);
  }
  let nodeId = idOf(root.current_node);
  const seen = new Set<Record<string, unknown>>();
  let passedAssistant = false;
  let reachedUser = false;
  let lastIndex: number | undefined;
  // Returns true once the user message that opened the turn has been walked.
  const visit = (message: Record<string, unknown>): boolean => {
    seen.add(message);
    const role = typeof asRecord(message.author)?.role === 'string' ? String(asRecord(message.author)?.role) : 'none';
    const contentType = asRecord(message.content)?.content_type;
    const label = typeof contentType === 'string' && contentType.length <= 48 ? `${role}:${contentType}` : role;
    inventory.walk(message, `turn[${label}]`);
    if (role === 'assistant') passedAssistant = true;
    return role === 'user' && passedAssistant;
  };
  // Same bound as the route parser: a long Pro turn holds hundreds of tool and sub-agent messages.
  for (let depth = 0; nodeId && depth < 20_000; depth += 1) {
    const node = nodes.get(nodeId);
    if (!node) break;
    if (node.message) {
      if (seen.has(node.message)) break;
      lastIndex = node.index ?? lastIndex;
      if (visit(node.message)) { reachedUser = true; break; }
    }
    nodeId = node.parent;
  }
  // A flat record can omit a message the chain passes through; it is chronological, so
  // continue back through it to the user message that opened the turn.
  if (!reachedUser && passedAssistant && lastIndex !== undefined) {
    for (let index = lastIndex - 1; index >= 0 && index >= lastIndex - 256; index -= 1) {
      const message = ordered[index]!;
      if (!seen.has(message) && visit(message)) break;
    }
  }
  return inventory.snapshot();
}

/** Validates a snapshot that crossed a message boundary; anything malformed is dropped. */
export function normalizeFieldInventory(value: unknown): FieldInventorySnapshot | null {
  const record = asRecord(value);
  const paths = asRecord(record?.paths);
  if (!record || record.version !== 1 || !paths) return null;
  const result: FieldInventorySnapshot = {
    version: 1,
    paths: {},
    droppedPaths: Number.isSafeInteger(record.droppedPaths) && Number(record.droppedPaths) >= 0 ? Number(record.droppedPaths) : 0,
    droppedValues: Number.isSafeInteger(record.droppedValues) && Number(record.droppedValues) >= 0 ? Number(record.droppedValues) : 0
  };
  let count = 0;
  for (const [path, values] of Object.entries(paths)) {
    if (count >= MAX_PATHS || path.length > MAX_PATH_CHARS + 1 || !Array.isArray(values)) { result.droppedPaths += 1; continue; }
    result.paths[path] = values.slice(0, MAX_VALUES).filter((item): item is InventoryValue =>
      item === null || typeof item === 'boolean' || (typeof item === 'number' && Number.isFinite(item)) ||
      (typeof item === 'string' && item.length <= MAX_STRING));
    count += 1;
  }
  return fitSnapshot(result);
}

export function inventoryPathCount(snapshot: FieldInventorySnapshot | null | undefined): number {
  return snapshot ? Object.keys(snapshot.paths).length : 0;
}

const ID_VALUE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$|^(user|org|acct|file|conv|msg|req|wf|chatcmpl|resp)[-_][A-Za-z0-9_-]{8,}$/i;

/** For exports without request IDs: identifier values become a placeholder, everything else stays. */
export function redactInventoryIds(snapshot: FieldInventorySnapshot): FieldInventorySnapshot {
  const paths: Record<string, InventoryValue[]> = {};
  for (const [path, values] of Object.entries(snapshot.paths)) {
    paths[path] = [...new Set(values.map((value) => typeof value === 'string' && ID_VALUE.test(value) ? '<id>' : value))];
  }
  return { ...snapshot, paths };
}
