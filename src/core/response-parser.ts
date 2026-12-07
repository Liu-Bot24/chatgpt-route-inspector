import { asRecord, nonEmptyString as stringValue } from './value';
import { EMPTY_ROUTE_FIELDS, type RouteFields } from './types';
import { SseDecoder, type DecodedSseEvent } from './sse-decoder';
import { parseUsageQuota } from './usage-quota';
import { taskFromMessage, taskFromMetadata } from './task-kind';
import { researchFromMetadata } from './research';
import { sameTaskTurn, taskIdentity, type TaskIdentity } from './task-identity';

type UnknownRecord = Record<string, unknown>;

function identifier(value: unknown): string | null {
  return stringValue(value) ?? stringValue(asRecord(value)?.id);
}

function booleanValue(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function mergeFields(base: RouteFields, next: Partial<RouteFields>): RouteFields {
  const result = { ...base };
  for (const [key, value] of Object.entries(next) as Array<[keyof RouteFields, RouteFields[keyof RouteFields]]>) {
    if (value !== null && value !== undefined) {
      (result as Record<keyof RouteFields, RouteFields[keyof RouteFields]>)[key] = value;
    }
  }
  return result;
}

function extractMetadata(metadata: UnknownRecord, modelKind: 'assistant' | 'server' | 'none' = 'none'): Partial<RouteFields> {
  const model = stringValue(metadata.model_slug);
  return {
    ...parseUsageQuota(metadata),
    taskKind: taskFromMetadata(metadata),
    responseModelSlug: modelKind === 'assistant' ? model : null,
    serverModelSlug: modelKind === 'server' ? model : null,
    defaultModelSlug: stringValue(metadata.default_model_slug),
    requestedModelExperience: stringValue(metadata.requested_model_experience),
    resolvedModelSlug: stringValue(metadata.resolved_model_slug),
    planType: stringValue(metadata.plan_type),
    requestId: stringValue(metadata.request_id),
    conversationId: stringValue(metadata.conversation_id),
    toolInvoked: booleanValue(metadata.tool_invoked),
    toolName: stringValue(metadata.tool_name),
    isSearch: booleanValue(metadata.is_search),
    hadImage: booleanValue(metadata.did_prompt_contain_image),
    fastConvo: booleanValue(metadata.fast_convo)
  };
}

function walkForFields(value: unknown, accumulator: RouteFields, depth = 0, budget = { count: 0 }): RouteFields {
  if (depth > 10 || budget.count > 3000) return accumulator;
  budget.count += 1;
  if (Array.isArray(value)) {
    let result = accumulator;
    for (const item of value) {
      if (budget.count > 3000) break;
      result = walkForFields(item, result, depth + 1, budget);
    }
    return result;
  }
  const record = asRecord(value);
  if (!record) return accumulator;

  let result = mergeFields(accumulator, { taskKind: taskFromMessage(record) });
  const metadata = asRecord(record.metadata);
  if (metadata) result = mergeFields(result, researchFromMetadata(metadata, record.id));
  if (record.type === 'server_ste_metadata' && metadata) {
    result = mergeFields(result, extractMetadata(metadata, 'server'));
  } else {
    result = mergeFields(result, extractMetadata(record));
    if (metadata) {
      const author = asRecord(record.author);
      result = mergeFields(result, extractMetadata(metadata, author?.role === 'assistant' ? 'assistant' : 'none'));
    }
  }

  if (typeof record.conversation_id === 'string') {
    result = mergeFields(result, { conversationId: record.conversation_id });
  }

  for (const [key, nested] of Object.entries(record)) {
    if (budget.count > 3000) break;
    // Message bodies and tool payloads are not metadata containers.
    if (['content', 'parts', 'text', 'args', 'arguments', 'input', 'output', 'report_message', 'widget_state'].includes(key)) continue;
    if (record.type === 'server_ste_metadata' && key === 'metadata') continue;
    if (nested && typeof nested === 'object') result = walkForFields(nested, result, depth + 1, budget);
  }
  return result;
}

export class ResponseStreamParser {
  private decoder = new SseDecoder();
  private fields: RouteFields = { ...EMPTY_ROUTE_FIELDS };

  constructor(private readonly onEvent?: (event: DecodedSseEvent) => void) {}

  private accept = (event: DecodedSseEvent): void => {
    if (event.reset) this.fields = { ...EMPTY_ROUTE_FIELDS };
    if (!event.done) this.fields = walkForFields(event.value, this.fields);
    this.onEvent?.(event);
  };

  push(text: string): RouteFields {
    this.decoder.push(text, this.accept);
    return { ...this.fields };
  }

  finish(): RouteFields {
    this.decoder.finish(this.accept);
    return { ...this.fields };
  }

  /** Events the decoder skipped at a size or complexity limit, by reason. */
  skipped(): Record<string, number> {
    return { ...this.decoder.skipped };
  }
}

export function parseSseResponse(raw: string): RouteFields {
  const parser = new ResponseStreamParser();
  parser.push(raw);
  return parser.finish();
}

function messageFields(message: UnknownRecord): RouteFields {
  const author = asRecord(message.author);
  const metadata = asRecord(message.metadata);
  if (!metadata) return { ...EMPTY_ROUTE_FIELDS, taskKind: taskFromMessage(message) };
  let fields = mergeFields(
    { ...EMPTY_ROUTE_FIELDS, taskKind: taskFromMessage(message) },
    extractMetadata(metadata, author?.role === 'assistant' ? 'assistant' : 'none')
  );
  const nestedServerMetadata = asRecord(metadata.server_ste_metadata);
  if (nestedServerMetadata) fields = mergeFields(fields, extractMetadata(nestedServerMetadata, 'server'));
  fields = mergeFields(fields, researchFromMetadata(metadata, message.id));
  return fields;
}

function hasModelEvidence(fields: RouteFields): boolean {
  return Boolean(
    fields.responseModelSlug ||
    fields.resolvedModelSlug ||
    fields.serverModelSlug
    || fields.taskKind
  );
}

interface ConversationNode {
  identity: TaskIdentity;
  key: string;
  messageId: string;
  parentId: string | null;
  role: string | null;
  fields: RouteFields;
  /** Position in a flat `messages` record; mapping records have no order. */
  index?: number;
}

/**
 * How far back a turn is walked to its user message. Long Pro answers put hundreds of tool and
 * sub-agent messages in one turn; the walk stops at the user message, and `visited` stops cycles.
 */
const MAX_TURN_MESSAGES = 20_000;

function fieldsForAssistant(
  node: ConversationNode,
  nodesById: Map<string, ConversationNode>,
  consumedParents?: Set<string>,
  ordered?: ConversationNode[]
): RouteFields {
  let fields = node.fields;
  let parentId = node.parentId;
  let last = node;
  let reachedUser = false;
  const visited = new Set<string>([node.key, node.messageId]);
  for (let depth = 0; parentId && depth < MAX_TURN_MESSAGES; depth += 1) {
    if (visited.has(parentId)) break;
    visited.add(parentId);
    const parent = nodesById.get(parentId);
    if (!parent) break;
    fields = mergeFields(parent.fields, fields);
    consumedParents?.add(parent.key);
    last = parent;
    if (parent.role === 'user') { reachedUser = true; break; }
    parentId = parent.parentId;
  }
  // A flat record can omit a message the chain passes through (the hidden tool call), which
  // cuts the turn off from its user message. The list is chronological, so take the nearest
  // earlier user message: the one the chain would have reached. Unlinked messages in between
  // are not borrowed; they may belong to another round.
  if (!reachedUser && ordered && last.index !== undefined) {
    for (let index = last.index - 1; index >= 0 && index >= last.index - 256; index -= 1) {
      const prior = ordered[index]!;
      if (prior.role !== 'user') continue;
      if (!visited.has(prior.key)) {
        fields = mergeFields(prior.fields, fields);
        consumedParents?.add(prior.key);
      }
      break;
    }
  }
  // The visible recap may have a missing parent while its generated image is a
  // sibling. Inspect only exact same-round nodes; do not borrow ordinary route fields.
  for (const sibling of new Set(nodesById.values())) {
    if (sibling === node || !sameTaskTurn(node.identity, sibling.identity)) continue;
    fields = mergeFields(fields, {
      taskKind: sibling.fields.taskKind,
      researchWidgetId: sibling.fields.researchWidgetId, researchMessageId: sibling.fields.researchMessageId,
      researchReportModel: sibling.fields.researchReportModel
    });
  }
  return fields;
}

function activeAssistant(
  currentNodeId: string,
  nodesById: Map<string, ConversationNode>
): ConversationNode | null {
  let node = nodesById.get(currentNodeId) ?? null;
  const visited = new Set<string>();
  for (let depth = 0; node && depth < 64; depth += 1) {
    if (visited.has(node.key)) return null;
    visited.add(node.key);
    if (node.role === 'assistant' || (node.role === 'tool' && node.fields.taskKind)) return node;
    node = node.parentId ? nodesById.get(node.parentId) ?? null : null;
  }
  return null;
}

export function parseConversationRecord(value: unknown): RouteFields[] {
  const root = asRecord(value);
  const mapping = asRecord(root?.mapping);
  const messages = Array.isArray(root?.messages) ? root.messages : null;
  if (!mapping && !messages) return [];

  const nodes: ConversationNode[] = [];
  const nodesById = new Map<string, ConversationNode>();
  const rawNodes = mapping
    ? Object.entries(mapping)
    : (messages ?? []).map((message, index) => [String(index), message] as const);
  for (const [key, rawNode] of rawNodes) {
    const node = asRecord(rawNode);
    const nestedMessage = asRecord(node?.message);
    const message = nestedMessage ?? node;
    const author = asRecord(message?.author);
    const parsed = {
      identity: taskIdentity(message ?? {}),
      key,
      messageId: stringValue(message?.id) ?? key,
      parentId: identifier(node?.parent) ?? identifier(message?.parent_id) ?? identifier(asRecord(message?.metadata)?.parent_id),
      role: stringValue(author?.role),
      fields: message ? messageFields(message) : { ...EMPTY_ROUTE_FIELDS },
      ...(mapping ? {} : { index: nodes.length })
    };
    nodes.push(parsed);
    nodesById.set(key, parsed);
    nodesById.set(parsed.messageId, parsed);
  }

  const currentNodeId = identifier(root?.current_node);
  if (currentNodeId) {
    const assistant = activeAssistant(currentNodeId, nodesById);
    if (assistant) {
      const fields = fieldsForAssistant(assistant, nodesById, undefined, mapping ? undefined : nodes);
      return hasModelEvidence(fields) ? [fields] : [];
    }
    // A paginated older page can reference a current node that is not part of that page.
    // It must not replace the current response with an older turn.
    return [];
  }

  const grouped = new Map<string, RouteFields>();
  const consumedParents = new Set<string>();
  for (const node of nodes.filter((candidate) => candidate.role === 'assistant')) {
    const fields = fieldsForAssistant(node, nodesById, consumedParents, mapping ? undefined : nodes);
    if (!hasModelEvidence(fields)) continue;
    const groupKey = fields.requestId ?? node.messageId ?? crypto.randomUUID();
    grouped.set(groupKey, mergeFields(grouped.get(groupKey) ?? { ...EMPTY_ROUTE_FIELDS }, fields));
  }

  for (const node of nodes) {
    if (node.role === 'assistant' || consumedParents.has(node.key) || !hasModelEvidence(node.fields)) continue;
    const groupKey = node.fields.requestId ?? node.messageId ?? crypto.randomUUID();
    grouped.set(groupKey, mergeFields(grouped.get(groupKey) ?? { ...EMPTY_ROUTE_FIELDS }, node.fields));
  }
  return [...grouped.values()];
}

export function parseResponseText(raw: string): RouteFields[] {
  if (/^\s*data:/m.test(raw)) return [parseSseResponse(raw)];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parseResponseValue(parsed);
  } catch {
    return [];
  }
}

export function parseResponseValue(parsed: unknown): RouteFields[] {
  const root = asRecord(parsed);
  if (asRecord(root?.mapping) || Array.isArray(root?.messages)) {
    return parseConversationRecord(parsed).map((fields) => mergeFields(fields, parseUsageQuota(parsed)));
  }
  return [walkForFields(parsed, { ...EMPTY_ROUTE_FIELDS })];
}

export function mergeRouteFields(...items: Array<Partial<RouteFields>>): RouteFields {
  return items.reduce<RouteFields>((result, item) => mergeFields(result, item), { ...EMPTY_ROUTE_FIELDS });
}
