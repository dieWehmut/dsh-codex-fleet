/**
 * Shared error primitives for dsh-codex-fleet.
 *
 * Every failure raised by the plugin uses CodexFleetError and the fixed
 * ErrorCodes vocabulary. toFailure() is the tool boundary: it returns
 * { ok: false, code, message } and never leaks stacks, causes, details or
 * raw upstream payloads.
 */

export const ErrorCodes = Object.freeze({
  CONFIG: 'CONFIG',
  INPUT: 'INPUT',
  NOT_FOUND: 'NOT_FOUND',
  STATE: 'STATE',
  CODEX: 'CODEX',
  TIMEOUT: 'TIMEOUT',
  CANCELLED: 'CANCELLED',
});

const MAX_MESSAGE_LENGTH = 500;
const DEFAULT_MESSAGE = '操作失败';
const REDACTED = '[REDACTED]';

/** Remove common credential shapes from arbitrary error text. */
function redactSecrets(text) {
  return text
    .replace(/\bBearer\s+[^\s,;]+/gi, `Bearer ${REDACTED}`)
    .replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, REDACTED)
    .replace(
      /\b([A-Za-z0-9_]*(?:api[_-]?key|token|secret|password|passwd|authorization)[A-Za-z0-9_]*)\b(\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi,
      (_match, key, separator) => `${key}${separator}${REDACTED}`,
    );
}

/**
 * Normalize an error message for transport: strip ANSI escapes and control
 * characters, collapse whitespace into a single line, redact secret-looking
 * values, fall back for empty input, and truncate to <= 500 characters.
 */
function sanitizeMessage(input, fallback = DEFAULT_MESSAGE) {
  if (typeof input !== 'string') return fallback;
  let text = input
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, ' ')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ');
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) return fallback;
  text = redactSecrets(text);
  if (text.length > MAX_MESSAGE_LENGTH) {
    let end = MAX_MESSAGE_LENGTH - 1;
    const last = text.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) end -= 1; // never split a surrogate pair
    text = `${text.slice(0, end).trimEnd()}…`;
  }
  return text;
}

export class CodexFleetError extends Error {
  /**
   * @param {string} code One of ErrorCodes.
   * @param {string} message Human-readable single-line message.
   * @param {{ cause?: unknown, details?: unknown }} [options]
   */
  constructor(code, message, options) {
    const safeMessage = sanitizeMessage(message);
    const opts = options !== null && typeof options === 'object' ? options : undefined;
    super(safeMessage, opts && 'cause' in opts ? { cause: opts.cause } : undefined);
    this.name = 'CodexFleetError';
    this.code = code;
    if (opts && 'details' in opts) this.details = opts.details;
  }
}

/** Throw a CodexFleetError(code, message) when condition is falsy. */
export function invariant(condition, code, message) {
  if (!condition) {
    throw new CodexFleetError(code, message === undefined ? '不变量被违反' : message);
  }
  return condition;
}

function isErrorCode(value) {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(ErrorCodes, value);
}

/**
 * Convert anything thrown into the tool result shape { ok:false, code, message }.
 * Messages are sanitized and truncated to <= 500 characters; stacks, causes,
 * details and arbitrary payloads are never exposed.
 */
export function toFailure(error, fallback = ErrorCodes.CODEX) {
  const fallbackCode = isErrorCode(fallback) ? fallback : ErrorCodes.CODEX;
  if (error instanceof CodexFleetError) {
    return {
      ok: false,
      code: isErrorCode(error.code) ? error.code : fallbackCode,
      message: sanitizeMessage(error.message),
    };
  }
  let code = fallbackCode;
  let messageInput;
  if (typeof error === 'string') {
    messageInput = error;
  } else if (error !== null && typeof error === 'object') {
    if (isErrorCode(error.code)) code = error.code;
    if (typeof error.message === 'string') messageInput = error.message;
  }
  return { ok: false, code, message: sanitizeMessage(messageInput) };
}
