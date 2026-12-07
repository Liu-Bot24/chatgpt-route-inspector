import { asRecord, nonEmptyString as stringValue, correlationId as correlationValue } from './value';
import { EMPTY_ROUTE_FIELDS, type RouteFields } from './types';
import { taskFromMessage } from './task-kind';

function parseRoot(raw: string): Record<string, unknown> | null {
  try {
    return asRecord(JSON.parse(raw) as unknown);
  } catch {
    return null;
  }
}

export interface ConversationCorrelation {
  conversationId: string | null;
  inputMessageId: string | null;
  parentMessageId: string | null;
}

export function parseConversationCorrelation(raw: string): ConversationCorrelation {
  return correlationFromRoot(parseRoot(raw));
}

function correlationFromRoot(root: Record<string, unknown> | null): ConversationCorrelation {
  const messages = Array.isArray(root?.messages) ? root.messages : [];
  const firstMessage = asRecord(messages[0]);
  return {
    conversationId: correlationValue(root?.conversation_id),
    inputMessageId: correlationValue(firstMessage?.id),
    parentMessageId: correlationValue(root?.parent_message_id)
  };
}

export function parseConversationRequest(raw: string): RouteFields {
  return fieldsFromRoot(parseRoot(raw));
}

export function parseConversationCapture(raw: string): { fields: RouteFields; correlation: ConversationCorrelation } {
  const root = parseRoot(raw);
  return { fields: fieldsFromRoot(root), correlation: correlationFromRoot(root) };
}

function fieldsFromRoot(root: Record<string, unknown> | null): RouteFields {
  if (!root) return { ...EMPTY_ROUTE_FIELDS };
  const mode = asRecord(root.conversation_mode);
  const messages = Array.isArray(root.messages) ? root.messages : [];
  const firstMessage = asRecord(messages[0]);
  const metadata = asRecord(firstMessage?.metadata);
  const selectedSources = Array.isArray(metadata?.selected_sources) ? metadata.selected_sources : null;

  return {
    ...EMPTY_ROUTE_FIELDS,
    taskKind: firstMessage ? taskFromMessage(firstMessage) : null,
    requestedModel: stringValue(root.model),
    thinkingEffort: stringValue(root.thinking_effort),
    conversationId: stringValue(root.conversation_id),
    conversationMode: stringValue(mode?.kind),
    selectedSourcesCount: selectedSources?.length ?? null
  };
}
