/**
 * Names the parser's own limit or decode code, or else the error's class name. A free-form
 * message is never kept: JSON and DOM errors can quote response text.
 */
export function parseFailureDetail(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const { message, name } = error as { message?: unknown; name?: unknown };
  if (typeof message === 'string' && /^[a-z][a-z0-9_]{2,47}$/.test(message)) return message;
  if (typeof name === 'string' && /^[A-Za-z]{2,40}$/.test(name) && name !== 'Error') return name;
  return null;
}
