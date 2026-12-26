import { asRecord, correlationId as boundedId } from './value';
import { ResponseStreamParser } from './response-parser';
import { EMPTY_ROUTE_FIELDS, type RouteFields } from './types';
import { streamTaskIdentities, type TaskIdentity } from './task-identity';
import { parseFailureDetail } from './failure';

const MAX_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_ENCODED_ITEM_BYTES = 1024 * 1024;
const MAX_ENVELOPES = 16;
const MAX_CORRELATION_IDS = 8;

export interface WebSocketRouteEvidence {
  topicId: string | null;
  fields: RouteFields;
  conversationIds: string[];
  messageIds: string[];
  parentIds: string[];
  taskIdentities: TaskIdentity[];
  terminal: boolean;
  streamEnded: boolean;
  errorCode?: string;
  /** Events skipped at a decoder limit over the topic's whole stream; set once it ends. */
  skipped?: Record<string, number>;
  /** Position of this item in the frame, for `parse`'s item callback. */
  itemIndex: number;
}

interface CorrelationAccumulator {
  conversationIds: string[];
  messageIds: string[];
  parentIds: string[];
  terminal: boolean;
  visited: number;
}

function pushUnique(values: string[], value: string | null): void {
  if (value && values.length < MAX_CORRELATION_IDS && !values.includes(value)) values.push(value);
}

function collectCorrelation(
  value: unknown,
  result: CorrelationAccumulator,
  depth = 0
): void {
  if (depth > 8 || result.visited >= 500) return;
  result.visited += 1;
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 32)) {
      if (result.visited >= 500) break;
      collectCorrelation(item, result, depth + 1);
    }
    return;
  }
  const record = asRecord(value);
  if (!record) return;

  pushUnique(result.conversationIds, boundedId(record.conversation_id));
  pushUnique(result.parentIds, boundedId(record.parent_id));
  pushUnique(result.parentIds, boundedId(record.parent));

  const author = asRecord(record.author);
  if (author) pushUnique(result.messageIds, boundedId(record.id));
  const message = asRecord(record.message);
  if (message) pushUnique(result.messageIds, boundedId(message.id));

  // A completed message may have no server metadata. Keep the topic until [DONE]
  // so later route patches can still update this answer.
  if (record.type === 'server_ste_metadata' || (depth === 0 && record.type === 'message_stream_complete')) {
    result.terminal = true;
  }

  for (const [key, nested] of Object.entries(record)) {
    if (result.visited >= 500) break;
    if (['content', 'parts', 'text', 'args', 'arguments', 'input', 'output'].includes(key)) continue;
    if (nested && typeof nested === 'object') collectCorrelation(nested, result, depth + 1);
  }
}

function emptyCorrelation(): CorrelationAccumulator {
  return {
    conversationIds: [],
    messageIds: [],
    parentIds: [],
    terminal: false,
    visited: 0
  };
}

interface TopicState {
  parser: ResponseStreamParser;
  correlation: CorrelationAccumulator;
  streamEnded: boolean;
  expiresAt: number;
  reset: boolean;
  taskIdentities: TaskIdentity[];
}

/** A socket multiplexes topics; never inherit delta paths/roles from another topic. */
export class WebSocketRouteParser {
  private topics = new Map<string, TopicState>();

  clear(): void { this.topics.clear(); }

  private state(): TopicState {
    const state: TopicState = {
      parser: new ResponseStreamParser((event) => {
        if (event.reset) {
          state.reset = true;
          state.correlation = emptyCorrelation();
          state.taskIdentities = [];
        }
        state.streamEnded ||= event.done;
        state.correlation.terminal ||= event.done;
        if (!event.done) {
          collectCorrelation(event.value, state.correlation);
          state.taskIdentities.push(...streamTaskIdentities(event.value).slice(0, 128 - state.taskIdentities.length));
        }
      }),
      correlation: emptyCorrelation(),
      streamEnded: false,
      expiresAt: 0,
      reset: false,
      taskIdentities: []
    };
    return state;
  }

  /** `onItem` sees each encoded item's SSE text transiently; evidence itself never holds it. */
  parse(raw: string, onItem?: (index: number, encodedItem: string) => void): WebSocketRouteEvidence[] {
    if (raw.length === 0 || raw.length > MAX_FRAME_BYTES) return [];
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch {
      return [];
    }
    if (!Array.isArray(parsed)) return [];

    const results: WebSocketRouteEvidence[] = [];
    const timestamp = Date.now();
    for (const [topic, state] of this.topics) if (state.expiresAt <= timestamp) this.topics.delete(topic);
    for (const [itemIndex, candidate] of parsed.slice(0, MAX_ENVELOPES).entries()) {
      const envelope = asRecord(candidate);
      const outerPayload = asRecord(envelope?.payload);
      const innerPayload = asRecord(outerPayload?.payload);
      const encodedItem = innerPayload?.encoded_item;
      if (typeof encodedItem !== 'string' || encodedItem.length === 0 || encodedItem.length > MAX_ENCODED_ITEM_BYTES) continue;
      onItem?.(itemIndex, encodedItem);
      const topic = boundedId(envelope?.topic_id);
      const state = topic ? this.topics.get(topic) ?? this.state() : this.state();
      const previous = state.correlation;
      state.correlation = emptyCorrelation();
      state.streamEnded = false;
      state.reset = false;
      state.taskIdentities = [];
      let fields: RouteFields;
      let errorCode: string | undefined;
      try {
        state.parser.push(encodedItem);
        // encoded_item contains whole SSE events; the delta context survives across items.
        fields = state.parser.finish();
      } catch (error) {
        fields = { ...EMPTY_ROUTE_FIELDS };
        const detail = parseFailureDetail(error);
        errorCode = detail ? `stream_decode_failed:${detail}` : 'stream_decode_failed';
        state.streamEnded = true;
      }
      const skipped = state.parser.skipped();
      const correlation = state.correlation;
      for (const key of ['conversationIds', 'messageIds', 'parentIds'] as const) {
        if (!state.reset && correlation[key].length === 0) correlation[key] = previous[key];
      }
      pushUnique(correlation.conversationIds, fields.conversationId);
      results.push({
        topicId: topic,
        fields,
        conversationIds: [...correlation.conversationIds],
        messageIds: [...correlation.messageIds],
        parentIds: [...correlation.parentIds],
        taskIdentities: [...state.taskIdentities],
        terminal: correlation.terminal,
        streamEnded: state.streamEnded,
        itemIndex,
        ...(errorCode ? { errorCode } : {}),
        ...(state.streamEnded && Object.keys(skipped).length > 0 ? { skipped } : {})
      });
      if (topic) {
        this.topics.delete(topic);
        if (!state.streamEnded) {
          if (this.topics.size >= 32) this.topics.delete(this.topics.keys().next().value!);
          state.expiresAt = timestamp + 10 * 60 * 1000;
          this.topics.set(topic, state);
        }
      }
    }
    return results;
  }
}

export function parseWebSocketFrame(raw: string): WebSocketRouteEvidence[] {
  return new WebSocketRouteParser().parse(raw);
}
