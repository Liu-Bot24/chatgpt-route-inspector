import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  conversationRecordInventory, FieldInventory, normalizeFieldInventory, redactInventoryIds, WITHHELD
} from '../../src/core/field-inventory';

const deltaStream = readFileSync(new URL('../fixtures/delta-response.sse', import.meta.url), 'utf8');

function streamInventory(chunk = deltaStream.length) {
  const inventory = new FieldInventory();
  for (let offset = 0; offset < deltaStream.length; offset += chunk) inventory.pushSse(deltaStream.slice(offset, offset + chunk), 'stream');
  inventory.finishSse('stream');
  return inventory.snapshot();
}

describe('FieldInventory', () => {
  it('keeps every route field of a delta stream, including the server report', () => {
    const { paths } = streamInventory();
    expect(paths['stream:delta.message.metadata.resolved_model_slug']).toEqual(['gpt-6-pro']);
    expect(paths['stream:delta.message.metadata.request_id']).toEqual(['req-delta']);
    expect(paths['stream:delta[server_ste_metadata].metadata.model_slug']).toEqual(['gpt-6-pro']);
    expect(paths['stream:delta_encoding']).toEqual(['v1']);
    expect(paths['stream:message[DONE]']).toEqual([true]);
  });

  it('keeps text paths but never their values, including inherited delta paths', () => {
    const snapshot = streamInventory();
    expect(JSON.stringify(snapshot)).not.toContain('SECRET');
    expect(snapshot.paths['stream:delta.message.content.parts.[]']).toEqual([WITHHELD]);
  });

  it('gives the same result however the stream is chunked', () => {
    expect(streamInventory(31)).toEqual(streamInventory());
    expect(streamInventory(1)).toEqual(streamInventory());
  });

  it('inventories a request body without its message text', () => {
    const inventory = new FieldInventory();
    inventory.walk({ model: 'gpt-6-pro', thinking_effort: 'max', messages: [{ content: { parts: ['SECRET_PROMPT'] } }] }, 'request');
    const { paths } = inventory.snapshot();
    expect(paths['request.model']).toEqual(['gpt-6-pro']);
    expect(paths['request.thinking_effort']).toEqual(['max']);
    expect(paths['request.messages[].content.parts[]']).toEqual([WITHHELD]);
  });

  it('withholds device details and file names but keeps the app surface', () => {
    const inventory = new FieldInventory();
    inventory.walk({ client_contextual_info: { app_surface: 'codex_browser', screen_width: 2560, pixel_ratio: 2 }, filename: 'a.pdf' }, 'request');
    const { paths } = inventory.snapshot();
    expect(paths['request.client_contextual_info.app_surface']).toEqual(['codex_browser']);
    expect(paths['request.client_contextual_info.screen_width']).toEqual([WITHHELD]);
    expect(paths['request.filename']).toEqual([WITHHELD]);
  });

  it('withholds credentials and long strings', () => {
    const inventory = new FieldInventory();
    inventory.walk({ access_token: 'abc', proof: 'p', note: 'x'.repeat(500), pro_skipped: true }, 'r');
    const { paths } = inventory.snapshot();
    expect(paths['r.access_token']).toEqual([WITHHELD]);
    expect(paths['r.proof']).toEqual([WITHHELD]);
    expect(paths['r.note']).toEqual([WITHHELD]);
    expect(paths['r.pro_skipped']).toEqual([true]);
  });

  it('counts what exceeds its limits instead of losing it silently', () => {
    const inventory = new FieldInventory();
    inventory.walk(Object.fromEntries(Array.from({ length: 1600 }, (_, index) => [`k${index}`, index])), 'r');
    const snapshot = inventory.snapshot();
    expect(Object.keys(snapshot.paths)).toHaveLength(1500);
    expect(snapshot.droppedPaths).toBe(100);
  });

  it('never throws on malformed stream text', () => {
    const inventory = new FieldInventory();
    expect(() => inventory.pushSse('event: delta\ndata: {not json\n\n', 'stream')).not.toThrow();
    expect(inventory.snapshot().paths['stream:delta(unparsed)']).toEqual([WITHHELD]);
  });
});

describe('conversationRecordInventory', () => {
  it('walks the current turn back to its user message, and the conversation itself', () => {
    const record = {
      title: 'SECRET_TITLE', default_model_slug: 'gpt-6-pro', current_node: 'a2',
      mapping: {
        u0: { message: { author: { role: 'user' }, content: { content_type: 'text', parts: ['OLD'] }, metadata: { old_turn: 1 } } },
        a0: { parent: 'u0', message: { author: { role: 'assistant' }, metadata: { model_slug: 'old' } } },
        u1: { parent: 'a0', message: { author: { role: 'user' }, content: { content_type: 'text', parts: ['SECRET'] }, metadata: {} } },
        a1: { parent: 'u1', message: { author: { role: 'assistant' }, content: { content_type: 'thoughts' }, metadata: { model_slug: 'gpt-6-pro' } } },
        a2: { parent: 'a1', message: { author: { role: 'assistant' }, content: { content_type: 'text' },
          metadata: { model_slug: 'gpt-6-pro', resolved_model_slug: 'gpt-6-mini', pro_skipped: false, finished_duration_sec: 48 } } }
      }
    };
    const snapshot = conversationRecordInventory(record)!;
    expect(snapshot.paths['conversation.default_model_slug']).toEqual(['gpt-6-pro']);
    expect(snapshot.paths['conversation.title']).toEqual([WITHHELD]);
    expect(snapshot.paths['turn[assistant:text].metadata.resolved_model_slug']).toEqual(['gpt-6-mini']);
    expect(snapshot.paths['turn[assistant:text].metadata.finished_duration_sec']).toEqual([48]);
    expect(snapshot.paths['turn[assistant:thoughts].metadata.model_slug']).toEqual(['gpt-6-pro']);
    expect(snapshot.paths['turn[user:text].content.content_type']).toEqual(['text']);
    expect(Object.keys(snapshot.paths).some((path) => path.includes('old_turn'))).toBe(false);
    expect(JSON.stringify(snapshot)).not.toContain('SECRET');
  });

  it('reads the flat messages record that newer conversations return', () => {
    const snapshot = conversationRecordInventory({
      title: 'SECRET_TITLE', current_node: { id: 'a1' },
      messages: [
        { id: 'u0', author: { role: 'user' }, content: { content_type: 'text', parts: ['OLD'] }, metadata: { old_turn: 1 } },
        { id: 'a0', parent_id: 'u0', author: { role: 'assistant' }, metadata: { model_slug: 'old' } },
        { id: 'u1', parent_id: { id: 'a0' }, author: { role: 'user' }, content: { content_type: 'text', parts: ['SECRET'] },
          metadata: { resolved_model_slug: 'gpt-6-mini' } },
        { id: 'a1', parent_id: { id: 'u1' }, author: { role: 'assistant' }, content: { content_type: 'text' },
          metadata: { model_slug: 'gpt-6-pro', finished_duration_sec: 39 } }
      ],
      page_info: { has_previous_page: false }
    })!;
    expect(snapshot.paths['turn[user:text].metadata.resolved_model_slug']).toEqual(['gpt-6-mini']);
    expect(snapshot.paths['turn[assistant:text].metadata.model_slug']).toEqual(['gpt-6-pro']);
    expect(snapshot.paths['conversation.page_info.has_previous_page']).toEqual([false]);
    expect(Object.keys(snapshot.paths).some((path) => path.includes('old_turn') || path.startsWith('conversation.messages'))).toBe(false);
    expect(JSON.stringify(snapshot)).not.toContain('SECRET');
  });
});

describe('normalizeFieldInventory and redactInventoryIds', () => {
  it('accepts its own snapshots and rejects other shapes', () => {
    const snapshot = streamInventory();
    expect(normalizeFieldInventory(JSON.parse(JSON.stringify(snapshot)))).toEqual(snapshot);
    expect(normalizeFieldInventory({ version: 2, paths: {} })).toBeNull();
    expect(normalizeFieldInventory({ version: 1, paths: { a: [{}] } })?.paths.a).toEqual([]);
  });

  it('replaces identifier values for exports without request IDs', () => {
    const redacted = redactInventoryIds({ version: 1, droppedPaths: 0, droppedValues: 0, paths: {
      id: ['6b06cff1-0ca4-83ea-9d06-1aa6b8f28949', 'msg_abcdefghijk'], model: ['gpt-6-pro']
    } });
    expect(redacted.paths).toEqual({ id: ['<id>'], model: ['gpt-6-pro'] });
  });
});
