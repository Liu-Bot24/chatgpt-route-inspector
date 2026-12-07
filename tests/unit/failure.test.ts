import { describe, expect, it } from 'vitest';
import { parseFailureDetail } from '../../src/core/failure';

describe('parseFailureDetail', () => {
  it('keeps the parser own limit and decode codes', () => {
    expect(parseFailureDetail(new Error('stream_metadata_limit'))).toBe('stream_metadata_limit');
    expect(parseFailureDetail(new Error('unsupported_delta_encoding'))).toBe('unsupported_delta_encoding');
  });

  it('never keeps a free-form message that could quote response text', () => {
    let syntax: unknown;
    try { JSON.parse('{"secret answer text'); } catch (error) { syntax = error; }
    expect(parseFailureDetail(syntax)).toBe('SyntaxError');
    expect(parseFailureDetail(new TypeError('network error while reading answer'))).toBe('TypeError');
    expect(parseFailureDetail(new Error('Some message with text'))).toBeNull();
    expect(parseFailureDetail('stream_metadata_limit')).toBeNull();
    expect(parseFailureDetail(null)).toBeNull();
  });
});
