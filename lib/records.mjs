/**
 * Task records and Codex rollout readers for dsh-codex-fleet.
 *
 * Task record layout: <stateDir>/records/<jobId>-<taskId>.jsonl
 * - Line 1: {"type":"meta", ...meta}
 * - Middle: {"type":"event","event":...} (one line per event)
 * - Last:   {"type":"result", ...result}
 * - Writes are atomic: serialize to a temp file in the records directory
 *   (mode 0o600), then rename over the final path. Directories are 0o700.
 * - jobId/taskId are restricted to [a-z0-9-]; any path that would escape the
 *   records directory is rejected with INPUT.
 * - Reads validate every line; malformed JSON or structural damage throws STATE.
 *
 * Rollout files are read-only: locates
 * <sessionsDir> (recursively) for rollout-*-<threadId>.jsonl within a bounded depth and
 * extracts response_item messages ({role,text}) from the JSONL stream.
 * All filesystem access goes through the injectable fsImpl (node:fs default).
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { CodexFleetError, ErrorCodes } from './errors.mjs';

export const RECORD_ID_RE = /^[a-z0-9-]{1,128}$/;
export const MAX_RECORD_FILENAME_LENGTH = 250;
export const RECORD_VIEWS = Object.freeze(['summary', 'full']);
export const DEFAULT_SESSIONS_DIR = '/root/.codex/sessions';
export const MAX_ROLLOUT_SEARCH_DEPTH = 8;

const THREAD_ID_UUID_RE =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const THREAD_ID_SLUG_RE = /^[a-z0-9-]{1,128}$/;

function fail(code, message, options) {
  return new CodexFleetError(code, message, options);
}

function singleLine(value) {
  return String(value).replace(/\s+/g, ' ').trim().slice(0, 300);
}

function describeValue(value) {
  if (typeof value === 'string') {
    const clipped = value.length > 80 ? `${value.slice(0, 77)}...` : value;
    return JSON.stringify(clipped);
  }
  return typeof value;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isSafeRecordId(value) {
  return typeof value === 'string' && RECORD_ID_RE.test(value);
}

function assertSafeId(label, value) {
  if (!isSafeRecordId(value)) {
    throw fail(
      ErrorCodes.INPUT,
      `invalid ${label} ${describeValue(value)}: must match ${RECORD_ID_RE}`,
    );
  }
}

function assertStateDir(stateDir) {
  if (typeof stateDir !== 'string' || stateDir.trim() === '') {
    throw fail(ErrorCodes.INPUT, 'stateDir must be a non-empty string');
  }
  return path.resolve(stateDir);
}

function resolveTaskRecordPaths(stateDir, jobId, taskId) {
  assertSafeId('jobId', jobId);
  assertSafeId('taskId', taskId);
  const stateRoot = assertStateDir(stateDir);
  const recordsDir = path.resolve(stateRoot, 'records');
  const fileName = `${jobId}-${taskId}.jsonl`;
  if (fileName.length > MAX_RECORD_FILENAME_LENGTH) {
    throw fail(
      ErrorCodes.INPUT,
      `record filename is too long (${fileName.length} > ${MAX_RECORD_FILENAME_LENGTH}): ${jobId}/${taskId}`,
    );
  }
  const filePath = path.resolve(recordsDir, fileName);
  const relative = path.relative(recordsDir, filePath);
  if (relative !== fileName || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw fail(
      ErrorCodes.INPUT,
      `record path escapes the records directory: ${describeValue(jobId)}/${describeValue(taskId)}`,
    );
  }
  return { stateRoot, recordsDir, fileName, filePath };
}

function stringifyJsonLine(value, label) {
  let json;
  try {
    json = JSON.stringify(value);
  } catch (err) {
    throw fail(
      ErrorCodes.INPUT,
      `${label} is not JSON-serializable: ${singleLine(err?.message ?? err)}`,
      { cause: err },
    );
  }
  if (typeof json !== 'string') {
    throw fail(ErrorCodes.INPUT, `${label} is not JSON-serializable`);
  }
  return json;
}

function validateFsSync(fsi, methods) {
  for (const method of methods) {
    if (typeof fsi?.[method] !== 'function') {
      throw fail(
        ErrorCodes.INPUT,
        `fsImpl must provide a ${method} function (sync fs API)`,
      );
    }
  }
}

/**
 * Create a task-record writer bound to <stateDir>/records.
 */
export function createRecordWriter(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const { stateDir, now = () => Date.now(), fsImpl = fs } = opts;
  const stateRoot = assertStateDir(stateDir);
  if (typeof now !== 'function') {
    throw fail(ErrorCodes.INPUT, 'now must be a function');
  }
  const fsi = fsImpl ?? fs;
  validateFsSync(fsi, ['mkdirSync', 'writeFileSync', 'renameSync']);
  const recordsDir = path.resolve(stateRoot, 'records');

  function tmpStamp() {
    let stamp = '0';
    try {
      const value = now();
      const millis = value instanceof Date ? value.getTime() : Number(value);
      if (Number.isFinite(millis)) stamp = Math.trunc(millis).toString(36);
    } catch {
      // fall through to default stamp
    }
    return stamp;
  }

  function recordPath(jobId, taskId) {
    return resolveTaskRecordPaths(stateRoot, jobId, taskId).filePath;
  }

  function ensureRecordsDir() {
    try {
      fsi.mkdirSync(recordsDir, { recursive: true, mode: 0o700 });
    } catch (err) {
      throw fail(
        ErrorCodes.STATE,
        `failed to create records directory: ${singleLine(err?.message ?? err)}`,
        { cause: err },
      );
    }
    if (typeof fsi.chmodSync === 'function') {
      try {
        fsi.chmodSync(recordsDir, 0o700);
      } catch {
        // best effort only; mkdir mode already requested 0o700
      }
    }
  }

  function cleanupTemp(tmpPath) {
    if (typeof fsi.unlinkSync !== 'function') return;
    try {
      fsi.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failures
    }
  }

  /**
   * Atomically write a task record. Returns the final record path.
   */
  function writeTaskRecord(jobId, taskId, payload) {
    const { fileName, filePath } = resolveTaskRecordPaths(stateRoot, jobId, taskId);
    if (!isPlainObject(payload)) {
      throw fail(ErrorCodes.INPUT, 'record payload must be an object with meta/events/result');
    }
    const { meta = {}, events = [], result = {} } = payload;
    if (!isPlainObject(meta)) {
      throw fail(ErrorCodes.INPUT, 'record meta must be an object');
    }
    if (!Array.isArray(events)) {
      throw fail(ErrorCodes.INPUT, 'record events must be an array');
    }
    if (!isPlainObject(result)) {
      throw fail(ErrorCodes.INPUT, 'record result must be an object');
    }

    // Reserve the envelope "type" key so caller data cannot spoof line kinds.
    const { type: _metaType, ...metaFields } = meta;
    const { type: _resultType, ...resultFields } = result;

    const lines = [stringifyJsonLine({ type: 'meta', ...metaFields }, 'meta')];
    for (let index = 0; index < events.length; index += 1) {
      const event = events[index];
      if (event === undefined || typeof event === 'function' || typeof event === 'symbol') {
        throw fail(ErrorCodes.INPUT, `events[${index}] is not JSON-serializable`);
      }
      lines.push(stringifyJsonLine({ type: 'event', event }, `events[${index}]`));
    }
    lines.push(stringifyJsonLine({ type: 'result', ...resultFields }, 'result'));
    const content = `${lines.join('\n')}\n`;

    ensureRecordsDir();
    const tmpName = `.${fileName}.${tmpStamp()}-${randomBytes(6).toString('hex')}.tmp`;
    const tmpPath = path.join(recordsDir, tmpName);
    try {
      fsi.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
      if (typeof fsi.chmodSync === 'function') {
        try {
          fsi.chmodSync(tmpPath, 0o600);
        } catch {
          // best effort only; writeFile mode already requested 0o600
        }
      }
      fsi.renameSync(tmpPath, filePath);
    } catch (err) {
      cleanupTemp(tmpPath);
      if (err instanceof CodexFleetError) throw err;
      throw fail(
        ErrorCodes.STATE,
        `failed to write record ${jobId}/${taskId}: ${singleLine(err?.message ?? err)}`,
        { cause: err },
      );
    }
    return filePath;
  }

  return { writeTaskRecord, recordPath };
}

/**
 * Read a task record.
 *
 * @param {{stateDir:string,jobId:string,taskId:string,view?:'summary'|'full',start?:number,end?:number,fsImpl?:object}} options
 * @returns {{jobId:string,taskId:string,view:'summary'|'full',total:number,events?:unknown[],result:object,meta:object}}
 */
export function readTaskRecord(options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const { stateDir, jobId, taskId, view = 'summary', start, end, fsImpl = fs } = opts;

  const { filePath } = resolveTaskRecordPaths(stateDir, jobId, taskId);
  if (typeof view !== 'string' || !RECORD_VIEWS.includes(view)) {
    throw fail(
      ErrorCodes.INPUT,
      `invalid view ${describeValue(view)}: must be one of: ${RECORD_VIEWS.join(', ')}`,
    );
  }
  if (start !== undefined && (!Number.isInteger(start) || start < 0)) {
    throw fail(ErrorCodes.INPUT, `start must be a non-negative integer, got ${describeValue(start)}`);
  }
  if (end !== undefined && (!Number.isInteger(end) || end < 0)) {
    throw fail(ErrorCodes.INPUT, `end must be a non-negative integer, got ${describeValue(end)}`);
  }

  const fsi = fsImpl ?? fs;
  if (typeof fsi?.readFileSync !== 'function') {
    throw fail(ErrorCodes.INPUT, 'fsImpl must provide a readFileSync function (sync fs API)');
  }

  let raw;
  try {
    raw = fsi.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw fail(ErrorCodes.NOT_FOUND, `record not found: ${jobId}/${taskId}`);
    }
    throw fail(
      ErrorCodes.STATE,
      `failed to read record ${jobId}/${taskId}: ${singleLine(err?.message ?? err)}`,
      { cause: err },
    );
  }

  const text = typeof raw === 'string' ? raw : String(raw);
  const lines = text.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0) {
    throw fail(ErrorCodes.STATE, `record ${jobId}/${taskId} is empty`);
  }

  const parsed = lines.map((line, index) => {
    if (line.trim() === '') {
      throw fail(
        ErrorCodes.STATE,
        `record ${jobId}/${taskId} contains an empty line at line ${index + 1}`,
      );
    }
    try {
      return JSON.parse(line);
    } catch (err) {
      throw fail(
        ErrorCodes.STATE,
        `record ${jobId}/${taskId} contains invalid JSON at line ${index + 1}: ${singleLine(err?.message ?? err)}`,
        { cause: err },
      );
    }
  });

  if (parsed.length < 2) {
    throw fail(
      ErrorCodes.STATE,
      `record ${jobId}/${taskId} is incomplete: expected meta and result lines`,
    );
  }

  const first = parsed[0];
  const last = parsed[parsed.length - 1];
  if (!isPlainObject(first) || first.type !== 'meta') {
    throw fail(ErrorCodes.STATE, `record ${jobId}/${taskId} first line must be a meta record`);
  }
  if (!isPlainObject(last) || last.type !== 'result') {
    throw fail(ErrorCodes.STATE, `record ${jobId}/${taskId} last line must be a result record`);
  }

  const events = [];
  for (let index = 1; index < parsed.length - 1; index += 1) {
    const line = parsed[index];
    if (
      !isPlainObject(line) ||
      line.type !== 'event' ||
      !Object.prototype.hasOwnProperty.call(line, 'event')
    ) {
      throw fail(
        ErrorCodes.STATE,
        `record ${jobId}/${taskId} has an invalid event record at line ${index + 1}`,
      );
    }
    events.push(line.event);
  }

  const { type: _metaType, ...meta } = first;
  const { type: _resultType, ...result } = last;
  const total = events.length;

  if (view === 'full') {
    const from = start ?? 0;
    const to = Math.min(end === undefined ? total : end, total);
    return {
      jobId,
      taskId,
      view,
      total,
      events: events.slice(from, to),
      result,
      meta,
    };
  }
  return { jobId, taskId, view, total, result, meta };
}

/** Thread ids are UUIDs or lowercase [a-z0-9-] slugs; anything else is invalid. */
export function isSafeThreadId(threadId) {
  if (typeof threadId !== 'string' || threadId.length === 0 || threadId.length > 128) {
    return false;
  }
  return THREAD_ID_UUID_RE.test(threadId) || THREAD_ID_SLUG_RE.test(threadId);
}

/**
 * Recursively locate rollout-*-<threadId>.jsonl under sessionsDir within a
 * bounded depth. Invalid thread ids, missing directories and missing files all
 * return null; this function never throws for lookup misses.
 */
export function findRolloutFile(threadId, options = {}) {
  if (!isSafeThreadId(threadId)) return null;
  const opts = isPlainObject(options) ? options : {};
  const { sessionsDir = DEFAULT_SESSIONS_DIR, fsImpl = fs } = opts;
  if (typeof sessionsDir !== 'string' || sessionsDir.trim() === '') return null;
  const fsi = fsImpl ?? fs;
  if (typeof fsi?.readdirSync !== 'function') return null;

  const root = path.resolve(sessionsDir);
  const suffix = `-${threadId}.jsonl`;
  const matches = [];
  const seen = new Set();

  function classify(entry, full) {
    if (entry && typeof entry === 'object') {
      if (typeof entry.isDirectory === 'function' && typeof entry.isFile === 'function') {
        return { isDir: entry.isDirectory(), isFile: entry.isFile() };
      }
    }
    try {
      const stat = fsi.statSync(full);
      return { isDir: stat.isDirectory(), isFile: stat.isFile() };
    } catch {
      return { isDir: false, isFile: false };
    }
  }

  function scan(dir, depth) {
    if (depth > MAX_ROLLOUT_SEARCH_DEPTH) return;
    let entries;
    try {
      entries = fsi.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      const name = typeof entry === 'string' ? entry : entry?.name;
      if (typeof name !== 'string' || name === '' || name === '.' || name === '..') continue;
      const full = path.join(dir, name);
      const { isDir, isFile } = classify(entry, full);
      if (isDir) {
        // Guard against symlink loops when stat-based classification is used.
        let key = full;
        try {
          if (typeof fsi.realpathSync === 'function') key = fsi.realpathSync(full);
        } catch {
          key = full;
        }
        if (seen.has(key)) continue;
        seen.add(key);
        scan(full, depth + 1);
      } else if (isFile) {
        if (name.startsWith('rollout-') && name.endsWith(suffix)) {
          matches.push(full);
        }
      }
    }
  }

  try {
    scan(root, 0);
  } catch {
    // Lookup must never throw for invalid/unreadable directories.
    return matches.length > 0 ? matches.sort().reverse()[0] : null;
  }
  if (matches.length === 0) return null;
  matches.sort((a, b) => {
    const baseA = path.basename(a);
    const baseB = path.basename(b);
    if (baseA !== baseB) return baseA < baseB ? 1 : -1;
    if (a === b) return 0;
    return a < b ? 1 : -1;
  });
  return matches[0];
}

function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part);
    } else if (isPlainObject(part)) {
      if (typeof part.text === 'string') parts.push(part.text);
      else if (typeof part.content === 'string') parts.push(part.content);
    }
  }
  return parts.join('\n');
}

/**
 * Read messages from a Codex rollout file. Returns {path:null,messages:[]}
 * when the file does not exist or the thread id is invalid.
 */
export function readRolloutMessages(threadId, options = {}) {
  const opts = isPlainObject(options) ? options : {};
  const { sessionsDir = DEFAULT_SESSIONS_DIR, fsImpl = fs } = opts;
  const filePath = findRolloutFile(threadId, { sessionsDir, fsImpl });
  if (!filePath) return { path: null, messages: [] };

  const fsi = fsImpl ?? fs;
  if (typeof fsi?.readFileSync !== 'function') {
    throw fail(ErrorCodes.INPUT, 'fsImpl must provide a readFileSync function (sync fs API)');
  }

  let raw;
  try {
    raw = fsi.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return { path: null, messages: [] };
    throw fail(
      ErrorCodes.STATE,
      `failed to read rollout ${threadId}: ${singleLine(err?.message ?? err)}`,
      { cause: err },
    );
  }

  const messages = [];
  const text = typeof raw === 'string' ? raw : String(raw);
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let record;
    try {
      record = JSON.parse(trimmed);
    } catch {
      // Rollout files may be appended live; skip lines that are not valid JSON.
      continue;
    }
    if (!isPlainObject(record)) continue;
    if (record.type === 'session_meta') continue;
    if (record.type !== 'response_item') continue;
    const payload = record.payload;
    if (!isPlainObject(payload) || payload.type !== 'message') continue;
    if (typeof payload.role !== 'string' || payload.role === '') continue;
    messages.push({ role: payload.role, text: extractMessageText(payload.content) });
  }
  return { path: filePath, messages };
}

export default createRecordWriter;
