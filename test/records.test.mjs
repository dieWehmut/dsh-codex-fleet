import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createRecordWriter,
  readTaskRecord,
  findRolloutFile,
  readRolloutMessages,
  isSafeThreadId,
  DEFAULT_SESSIONS_DIR,
  MAX_ROLLOUT_SEARCH_DEPTH,
} from '../lib/records.mjs';
import { CodexFleetError, ErrorCodes } from '../lib/errors.mjs';

const JOB_ID = 'job-abc123-def456';
const TASK_ID = 't1';
const THREAD_UUID = '01a2541f-eb89-7f80-a3ac-5cc95fd432fc';
const THREAD_SLUG = 'thread-abc123';

function makeTmpDir(t, prefix = 'codex-fleet-records-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function expectCodeError(fn, code, messagePattern) {
  assert.throws(fn, (err) => {
    assert.ok(err instanceof CodexFleetError, `expected CodexFleetError, got ${err?.name}`);
    assert.equal(err.code, code);
    if (messagePattern) assert.match(err.message, messagePattern);
    return true;
  });
}

function writeRawRecord(stateDir, jobId, taskId, content) {
  const recordsDir = path.join(stateDir, 'records');
  fs.mkdirSync(recordsDir, { recursive: true, mode: 0o700 });
  const filePath = path.join(recordsDir, `${jobId}-${taskId}.jsonl`);
  fs.writeFileSync(filePath, content, { mode: 0o600 });
  return filePath;
}

function makeRolloutFile(sessionsDir, threadId, lines, { relParts = ['2026', '01', '02'], timestamp = '2026-01-02T03-04-05' } = {}) {
  const dir = path.join(sessionsDir, ...relParts);
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `rollout-${timestamp}-${threadId}.jsonl`);
  const content = lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line))).join('\n');
  fs.writeFileSync(filePath, `${content}\n`, { mode: 0o600 });
  return filePath;
}

test('createRecordWriter validates options, ids and never escapes the records directory', (t) => {
  const stateDir = makeTmpDir(t);

  expectCodeError(() => createRecordWriter(), ErrorCodes.INPUT);
  expectCodeError(() => createRecordWriter({}), ErrorCodes.INPUT);
  expectCodeError(() => createRecordWriter({ stateDir: '' }), ErrorCodes.INPUT);
  expectCodeError(() => createRecordWriter({ stateDir: 42 }), ErrorCodes.INPUT);
  expectCodeError(() => createRecordWriter({ stateDir, now: 'not-a-function' }), ErrorCodes.INPUT);
  expectCodeError(() => createRecordWriter({ stateDir, fsImpl: {} }), ErrorCodes.INPUT);

  const writer = createRecordWriter({ stateDir, now: () => 1767225600000 });
  assert.equal(writer.recordPath(JOB_ID, TASK_ID), path.join(stateDir, 'records', `${JOB_ID}-${TASK_ID}.jsonl`));

  const badIds = [
    '',
    'JOB-UPPER',
    'has space',
    'has_underscore',
    'has.dot',
    '../escape',
    '..',
    'a/b',
    'a\\b',
    'job-..-x',
    'x'.repeat(129),
    null,
    undefined,
    42,
    {},
  ];
  for (const bad of badIds) {
    expectCodeError(() => writer.recordPath(bad, TASK_ID), ErrorCodes.INPUT);
    expectCodeError(() => writer.recordPath(JOB_ID, bad), ErrorCodes.INPUT);
    expectCodeError(
      () => writer.writeTaskRecord(bad, TASK_ID, { meta: {}, events: [], result: {} }),
      ErrorCodes.INPUT,
    );
    expectCodeError(
      () => writer.writeTaskRecord(JOB_ID, bad, { meta: {}, events: [], result: {} }),
      ErrorCodes.INPUT,
    );
    expectCodeError(
      () => readTaskRecord({ stateDir, jobId: bad, taskId: TASK_ID }),
      ErrorCodes.INPUT,
    );
    expectCodeError(
      () => readTaskRecord({ stateDir, jobId: JOB_ID, taskId: bad }),
      ErrorCodes.INPUT,
    );
  }
  // Nothing was written by any rejected call.
  assert.equal(fs.existsSync(path.join(stateDir, 'records')), false);
  assert.equal(fs.existsSync(path.join(stateDir, 'escape.jsonl')), false);
});

test('writeTaskRecord writes the JSONL envelope and readTaskRecord round-trips summary and full', (t) => {
  const stateDir = makeTmpDir(t);
  const writer = createRecordWriter({ stateDir });
  const meta = {
    jobId: JOB_ID,
    taskId: TASK_ID,
    name: 'demo',
    createdAt: '2026-01-01T00:00:00.000Z',
  };
  const events = [
    { type: 'thread.started', thread_id: 'thread-1' },
    { type: 'item.completed', item: { type: 'agent_message', text: 'hello' } },
    { type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 3 } },
    { type: 'custom', nested: { flag: true, list: [1, 2, 3] } },
  ];
  const result = { status: 'completed', exitCode: 0, finalText: 'hello', usage: null };

  const recordPath = writer.writeTaskRecord(JOB_ID, TASK_ID, { meta, events, result });
  const expectedPath = path.join(stateDir, 'records', `${JOB_ID}-${TASK_ID}.jsonl`);
  assert.equal(recordPath, expectedPath);
  assert.equal(fs.existsSync(expectedPath), true);

  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(path.join(stateDir, 'records')).mode & 0o777, 0o700);
    assert.equal(fs.statSync(expectedPath).mode & 0o777, 0o600);
  }

  // No temp files left behind.
  assert.deepEqual(fs.readdirSync(path.join(stateDir, 'records')), [`${JOB_ID}-${TASK_ID}.jsonl`]);

  // Raw JSONL layout: meta, one event line per event, result.
  const rawLines = fs.readFileSync(expectedPath, 'utf8').split('\n').filter((line) => line !== '');
  assert.equal(rawLines.length, events.length + 2);
  const parsedLines = rawLines.map((line) => JSON.parse(line));
  assert.deepEqual(parsedLines[0], { type: 'meta', ...meta });
  for (let i = 0; i < events.length; i += 1) {
    assert.deepEqual(parsedLines[i + 1], { type: 'event', event: events[i] });
  }
  assert.deepEqual(parsedLines[parsedLines.length - 1], { type: 'result', ...result });
  assert.ok(fs.readFileSync(expectedPath, 'utf8').endsWith('\n'));

  // Summary view: everything except events.
  const summary = readTaskRecord({ stateDir, jobId: JOB_ID, taskId: TASK_ID });
  assert.deepEqual(summary, {
    jobId: JOB_ID,
    taskId: TASK_ID,
    view: 'summary',
    total: events.length,
    result,
    meta,
  });
  assert.equal(Object.prototype.hasOwnProperty.call(summary, 'events'), false);
  assert.deepEqual(
    readTaskRecord({ stateDir, jobId: JOB_ID, taskId: TASK_ID, view: 'summary' }),
    summary,
  );

  // Full view returns all events.
  const full = readTaskRecord({ stateDir, jobId: JOB_ID, taskId: TASK_ID, view: 'full' });
  assert.deepEqual(full, {
    jobId: JOB_ID,
    taskId: TASK_ID,
    view: 'full',
    total: events.length,
    events,
    result,
    meta,
  });

  // Pagination with [start, end) slicing.
  const page = readTaskRecord({ stateDir, jobId: JOB_ID, taskId: TASK_ID, view: 'full', start: 1, end: 3 });
  assert.deepEqual(page.events, events.slice(1, 3));
  assert.equal(page.total, events.length);
  assert.deepEqual(
    readTaskRecord({ stateDir, jobId: JOB_ID, taskId: TASK_ID, view: 'full', start: 2 }).events,
    events.slice(2),
  );
  assert.deepEqual(
    readTaskRecord({ stateDir, jobId: JOB_ID, taskId: TASK_ID, view: 'full', start: 0, end: 2 }).events,
    events.slice(0, 2),
  );
  // end beyond total is clamped to total.
  for (const end of [events.length, events.length + 1, 9999]) {
    const clamped = readTaskRecord({ stateDir, jobId: JOB_ID, taskId: TASK_ID, view: 'full', start: 0, end });
    assert.deepEqual(clamped.events, events);
    assert.equal(clamped.total, events.length);
  }
  // start beyond total yields an empty page; empty ranges stay empty.
  assert.deepEqual(
    readTaskRecord({ stateDir, jobId: JOB_ID, taskId: TASK_ID, view: 'full', start: 100 }).events,
    [],
  );
  assert.deepEqual(
    readTaskRecord({ stateDir, jobId: JOB_ID, taskId: TASK_ID, view: 'full', start: 3, end: 1 }).events,
    [],
  );
  assert.deepEqual(
    readTaskRecord({ stateDir, jobId: JOB_ID, taskId: TASK_ID, view: 'full', start: 2, end: 2 }).events,
    [],
  );
  assert.deepEqual(
    readTaskRecord({ stateDir, jobId: JOB_ID, taskId: TASK_ID, view: 'full', start: 0, end: 0 }).events,
    [],
  );

  // Invalid view and range values are rejected with INPUT.
  for (const view of ['raw', 'SUMMARY', '', null, 1]) {
    expectCodeError(
      () => readTaskRecord({ stateDir, jobId: JOB_ID, taskId: TASK_ID, view }),
      ErrorCodes.INPUT,
    );
  }
  for (const bad of [-1, 1.5, '1', NaN, Infinity, -Infinity, null, {}, []]) {
    expectCodeError(
      () => readTaskRecord({ stateDir, jobId: JOB_ID, taskId: TASK_ID, view: 'full', start: bad }),
      ErrorCodes.INPUT,
    );
    expectCodeError(
      () => readTaskRecord({ stateDir, jobId: JOB_ID, taskId: TASK_ID, view: 'full', end: bad }),
      ErrorCodes.INPUT,
    );
  }
});

test('writeTaskRecord defaults optional fields, reserves the envelope type key, and overwrites atomically', (t) => {
  const stateDir = makeTmpDir(t);
  const writer = createRecordWriter({ stateDir });

  // Empty payload is allowed.
  writer.writeTaskRecord(JOB_ID, TASK_ID, {});
  const empty = readTaskRecord({ stateDir, jobId: JOB_ID, taskId: TASK_ID, view: 'full' });
  assert.deepEqual(empty, {
    jobId: JOB_ID,
    taskId: TASK_ID,
    view: 'full',
    total: 0,
    events: [],
    result: {},
    meta: {},
  });

  // Caller-supplied type keys cannot spoof the envelope; they are dropped from meta/result.
  const path2 = writer.writeTaskRecord(JOB_ID, 't2', {
    meta: { type: 'result', label: 'x' },
    events: [{ type: 'meta', value: 1 }],
    result: { type: 'meta', ok: true },
  });
  const lines = fs.readFileSync(path2, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
  assert.equal(lines[0].type, 'meta');
  assert.equal(lines[1].type, 'event');
  assert.equal(lines[lines.length - 1].type, 'result');
  assert.deepEqual(lines[0], { type: 'meta', label: 'x' });
  assert.deepEqual(lines[1], { type: 'event', event: { type: 'meta', value: 1 } });
  assert.deepEqual(lines[lines.length - 1], { type: 'result', ok: true });

  // Overwriting replaces the old content and leaves no temp files.
  writer.writeTaskRecord(JOB_ID, TASK_ID, {
    meta: { version: 1 },
    events: [{ n: 1 }],
    result: { status: 'running' },
  });
  writer.writeTaskRecord(JOB_ID, TASK_ID, {
    meta: { version: 2 },
    events: [{ n: 2 }, { n: 3 }],
    result: { status: 'completed' },
  });
  const replaced = readTaskRecord({ stateDir, jobId: JOB_ID, taskId: TASK_ID, view: 'full' });
  assert.equal(replaced.total, 2);
  assert.deepEqual(replaced.events, [{ n: 2 }, { n: 3 }]);
  assert.deepEqual(replaced.meta, { version: 2 });
  assert.deepEqual(replaced.result, { status: 'completed' });
  const names = fs.readdirSync(path.join(stateDir, 'records'));
  assert.equal(names.some((name) => name.endsWith('.tmp')), false);
});

test('writeTaskRecord uses the injectable fsImpl and cleans up temp files on failure', (t) => {
  const stateDir = makeTmpDir(t);
  const calls = [];
  const wrapped = {
    mkdirSync: (...args) => fs.mkdirSync(...args),
    chmodSync: (...args) => fs.chmodSync(...args),
    writeFileSync: (filePath, data, options) => {
      calls.push({ op: 'write', filePath });
      return fs.writeFileSync(filePath, data, options);
    },
    renameSync: (from, to) => {
      calls.push({ op: 'rename', from, to });
      return fs.renameSync(from, to);
    },
    unlinkSync: (...args) => fs.unlinkSync(...args),
    readFileSync: (...args) => fs.readFileSync(...args),
  };
  const writer = createRecordWriter({ stateDir, fsImpl: wrapped, now: () => 1767225600000 });
  const finalPath = writer.writeTaskRecord(JOB_ID, TASK_ID, {
    meta: { ok: true },
    events: [1],
    result: { done: true },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].op, 'write');
  assert.equal(path.dirname(calls[0].filePath), path.join(stateDir, 'records'));
  assert.ok(path.basename(calls[0].filePath).startsWith(`.${JOB_ID}-${TASK_ID}.`));
  assert.ok(calls[0].filePath.endsWith('.tmp'));
  assert.notEqual(calls[0].filePath, finalPath);
  assert.equal(calls[1].op, 'rename');
  assert.equal(calls[1].from, calls[0].filePath);
  assert.equal(calls[1].to, finalPath);
  assert.deepEqual(
    readTaskRecord({ stateDir, jobId: JOB_ID, taskId: TASK_ID }),
    { jobId: JOB_ID, taskId: TASK_ID, view: 'summary', total: 1, result: { done: true }, meta: { ok: true } },
  );

  // Failure during rename keeps nothing behind and surfaces STATE.
  const failingStateDir = makeTmpDir(t);
  const failingFs = {
    ...wrapped,
    mkdirSync: (...args) => fs.mkdirSync(...args),
    writeFileSync: (filePath, data, options) => fs.writeFileSync(filePath, data, options),
    renameSync: () => {
      throw Object.assign(new Error('simulated rename failure'), { code: 'EIO' });
    },
    unlinkSync: (...args) => fs.unlinkSync(...args),
  };
  const failingWriter = createRecordWriter({ stateDir: failingStateDir, fsImpl: failingFs });
  expectCodeError(
    () =>
      failingWriter.writeTaskRecord(JOB_ID, TASK_ID, { meta: {}, events: [1], result: {} }),
    ErrorCodes.STATE,
    /failed to write record/,
  );
  assert.deepEqual(fs.readdirSync(path.join(failingStateDir, 'records')), []);
  expectCodeError(
    () => readTaskRecord({ stateDir: failingStateDir, jobId: JOB_ID, taskId: TASK_ID }),
    ErrorCodes.NOT_FOUND,
  );
});

test('writeTaskRecord rejects invalid payloads and non-JSON-serializable events with INPUT', (t) => {
  const stateDir = makeTmpDir(t);
  const writer = createRecordWriter({ stateDir });

  const circular = {};
  circular.self = circular;

  const badPayloads = [
    null,
    'nope',
    [],
    { meta: 'nope', events: [], result: {} },
    { meta: [], events: [], result: {} },
    { meta: {}, events: 'nope', result: {} },
    { meta: {}, events: {}, result: {} },
    { meta: {}, events: [], result: [] },
    { meta: {}, events: [], result: 'nope' },
    { meta: {}, events: [undefined], result: {} },
    { meta: {}, events: [() => {}], result: {} },
    { meta: {}, events: [Symbol('x')], result: {} },
    { meta: {}, events: [1n], result: {} },
    { meta: {}, events: [circular], result: {} },
    { meta: { big: 1n }, events: [], result: {} },
    { meta: {}, events: [], result: { big: 1n } },
  ];
  for (const payload of badPayloads) {
    expectCodeError(
      () => writer.writeTaskRecord(JOB_ID, TASK_ID, payload),
      ErrorCodes.INPUT,
    );
  }
  expectCodeError(() => writer.writeTaskRecord(JOB_ID, TASK_ID), ErrorCodes.INPUT);
  assert.equal(fs.existsSync(path.join(stateDir, 'records')), false);
});

test('readTaskRecord throws NOT_FOUND for missing records and INPUT for invalid options', (t) => {
  const stateDir = makeTmpDir(t);
  const writer = createRecordWriter({ stateDir });

  expectCodeError(
    () => readTaskRecord({ stateDir, jobId: JOB_ID, taskId: TASK_ID }),
    ErrorCodes.NOT_FOUND,
  );
  // A record exists for one task, but not for a sibling id.
  writer.writeTaskRecord(JOB_ID, 't1', { meta: {}, events: [], result: {} });
  expectCodeError(
    () => readTaskRecord({ stateDir, jobId: JOB_ID, taskId: 't2' }),
    ErrorCodes.NOT_FOUND,
  );
  expectCodeError(() => readTaskRecord(), ErrorCodes.INPUT);
  expectCodeError(() => readTaskRecord({ jobId: JOB_ID, taskId: TASK_ID }), ErrorCodes.INPUT);
  expectCodeError(
    () => readTaskRecord({ stateDir: '', jobId: JOB_ID, taskId: TASK_ID }),
    ErrorCodes.INPUT,
  );
  expectCodeError(
    () => readTaskRecord({ stateDir, jobId: '../job', taskId: TASK_ID }),
    ErrorCodes.INPUT,
  );
  expectCodeError(
    () => readTaskRecord({ stateDir, jobId: JOB_ID, taskId: '../t1' }),
    ErrorCodes.INPUT,
  );
  expectCodeError(
    () => readTaskRecord({ stateDir, jobId: JOB_ID, taskId: TASK_ID, fsImpl: {} }),
    ErrorCodes.INPUT,
  );
});

test('readTaskRecord throws STATE for malformed JSON, blanks, and bad envelopes', (t) => {
  const stateDir = makeTmpDir(t);
  const cases = [
    ['partial-json', '{"type":"meta","jobId":"x"}\n{"type":"event",\n{"type":"result"}\n'],
    ['garbage-event', '{"type":"meta"}\nnot-json-at-all\n{"type":"result"}\n'],
    ['garbage-meta', 'not-json\n{"type":"event","event":1}\n{"type":"result"}\n'],
    ['empty-file', ''],
    ['only-newline', '\n'],
    ['only-meta', '{"type":"meta"}\n'],
    ['only-result', '{"type":"result"}\n'],
    ['wrong-first-type', '{"type":"event","event":1}\n{"type":"result"}\n'],
    ['wrong-last-type', '{"type":"meta"}\n{"type":"event","event":1}\n'],
    ['event-missing-field', '{"type":"meta"}\n{"type":"event"}\n{"type":"result"}\n'],
    ['event-wrong-middle', '{"type":"meta"}\n{"type":"result"}\n{"type":"result"}\n'],
    ['blank-middle-line', '{"type":"meta"}\n\n{"type":"result"}\n'],
    ['non-object-line', '{"type":"meta"}\n123\n{"type":"result"}\n'],
    ['array-line', '{"type":"meta"}\n[1,2]\n{"type":"result"}\n'],
    ['result-before-meta', '{"type":"result"}\n{"type":"meta"}\n'],
    ['extra-after-result', '{"type":"meta"}\n{"type":"result"}\n{"type":"meta"}\n'],
  ];
  for (const [label, content] of cases) {
    const taskId = `c-${label}`;
    writeRawRecord(stateDir, JOB_ID, taskId, content);
    expectCodeError(
      () => readTaskRecord({ stateDir, jobId: JOB_ID, taskId }),
      ErrorCodes.STATE,
      /record/,
    );
    expectCodeError(
      () => readTaskRecord({ stateDir, jobId: JOB_ID, taskId, view: 'full' }),
      ErrorCodes.STATE,
    );
  }
});

test('findRolloutFile locates nested rollout files and returns null for misses and invalid thread ids', (t) => {
  const sessionsDir = makeTmpDir(t, 'codex-fleet-sessions-');
  const file = makeRolloutFile(sessionsDir, THREAD_UUID, [
    { type: 'session_meta', payload: { id: THREAD_UUID } },
  ]);
  assert.equal(findRolloutFile(THREAD_UUID, { sessionsDir }), file);

  // Directly under sessionsDir, matching rollout-<threadId>.jsonl is also found.
  const shallowThread = THREAD_SLUG;
  const shallowFile = path.join(sessionsDir, `rollout-${shallowThread}.jsonl`);
  fs.writeFileSync(shallowFile, '{"type":"session_meta","payload":{}}\n');
  assert.equal(findRolloutFile(shallowThread, { sessionsDir }), shallowFile);

  // A shallow file matching another slug must not leak into a different lookup.
  assert.equal(findRolloutFile('thread-abc124', { sessionsDir }), null);
  // Missing sessionsDir returns null.
  assert.equal(findRolloutFile(THREAD_UUID, { sessionsDir: path.join(sessionsDir, 'missing') }), null);
  assert.equal(findRolloutFile(THREAD_UUID, { sessionsDir: '' }), null);

  // Invalid thread ids always return null, never throw.
  const invalidThreadIds = [
    '',
    '..',
    '../escape',
    'a/b',
    'a\\b',
    'has.dot',
    'UPPER-CASE',
    'has space',
    'has_underscore',
    'x'.repeat(129),
    null,
    undefined,
    42,
    {},
    [],
  ];
  for (const bad of invalidThreadIds) {
    assert.equal(isSafeThreadId(bad), false);
    assert.equal(findRolloutFile(bad, { sessionsDir }), null);
    assert.deepEqual(readRolloutMessages(bad, { sessionsDir }), { path: null, messages: [] });
  }
  assert.equal(isSafeThreadId(THREAD_UUID), true);
  assert.equal(isSafeThreadId(THREAD_SLUG), true);

  // Files nested deeper than the search depth are ignored.
  const tooDeepParts = [];
  for (let i = 0; i <= MAX_ROLLOUT_SEARCH_DEPTH + 1; i += 1) tooDeepParts.push(`d${i}`);
  const tooDeepDir = path.join(sessionsDir, ...tooDeepParts);
  fs.mkdirSync(tooDeepDir, { recursive: true });
  fs.writeFileSync(path.join(tooDeepDir, `rollout-2026-01-02-${THREAD_UUID}.jsonl`), '');
  assert.equal(findRolloutFile(THREAD_UUID, { sessionsDir }), file);
});

test('readRolloutMessages parses session_meta and response_item messages', (t) => {
  const sessionsDir = makeTmpDir(t, 'codex-fleet-sessions-');
  const lines = [
    {
      timestamp: '2026-01-02T03:04:05.000Z',
      type: 'session_meta',
      payload: { id: THREAD_UUID, session_id: THREAD_UUID, cwd: '/tmp', base_instructions: { text: 'x' } },
    },
    { type: 'event_msg', payload: { type: 'task_started' } },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'developer',
        content: [{ type: 'input_text', text: 'developer instructions' }],
      },
    },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: 'hello' },
          { type: 'input_text', text: 'world' },
        ],
      },
    },
    {
      type: 'response_item',
      payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'thinking' }] },
    },
    {
      type: 'response_item',
      payload: { type: 'function_call', name: 'shell', arguments: '{}', call_id: 'call_1' },
    },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'done', annotations: [], logprobs: [] }],
      },
    },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: 'plain string content' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [] } },
    '',
    '{broken json from a live writer',
    { type: 'event_msg', payload: { type: 'turn_completed' } },
  ];
  const file = makeRolloutFile(sessionsDir, THREAD_UUID, lines);

  const result = readRolloutMessages(THREAD_UUID, { sessionsDir });
  assert.deepEqual(result, {
    path: file,
    messages: [
      { role: 'developer', text: 'developer instructions' },
      { role: 'user', text: 'hello\nworld' },
      { role: 'assistant', text: 'done' },
      { role: 'user', text: 'plain string content' },
      { role: 'assistant', text: '' },
    ],
  });

  // Missing thread and missing sessionsDir return the null shape instead of throwing.
  assert.deepEqual(readRolloutMessages('thread-missing', { sessionsDir }), {
    path: null,
    messages: [],
  });
  assert.deepEqual(
    readRolloutMessages(THREAD_UUID, { sessionsDir: path.join(sessionsDir, 'missing') }),
    { path: null, messages: [] },
  );
});

test('readRolloutMessages handles a rollout with only session_meta and supports a fake fsImpl', (t) => {
  const sessionsDir = makeTmpDir(t, 'codex-fleet-sessions-');
  const file = makeRolloutFile(sessionsDir, THREAD_SLUG, [
    { type: 'session_meta', payload: { id: THREAD_SLUG, cwd: '/tmp' } },
  ]);
  assert.deepEqual(readRolloutMessages(THREAD_SLUG, { sessionsDir }), { path: file, messages: [] });

  const readCalls = [];
  const fakeFs = {
    readdirSync: (...args) => fs.readdirSync(...args),
    readFileSync: (target, encoding) => {
      readCalls.push([target, encoding]);
      return fs.readFileSync(target, encoding);
    },
    statSync: (...args) => fs.statSync(...args),
  };
  const result = readRolloutMessages(THREAD_SLUG, { sessionsDir, fsImpl: fakeFs });
  assert.deepEqual(result, { path: file, messages: [] });
  assert.deepEqual(readCalls, [[file, 'utf8']]);
  assert.equal(findRolloutFile(THREAD_SLUG, { sessionsDir, fsImpl: fakeFs }), file);
  assert.equal(DEFAULT_SESSIONS_DIR, '/root/.codex/sessions');
});
