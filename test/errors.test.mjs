import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CodexFleetError,
  ErrorCodes,
  invariant,
  toFailure,
} from '../lib/errors.mjs';

const EXPECTED_CODES = Object.freeze({
  CONFIG: 'CONFIG',
  INPUT: 'INPUT',
  NOT_FOUND: 'NOT_FOUND',
  STATE: 'STATE',
  CODEX: 'CODEX',
  TIMEOUT: 'TIMEOUT',
  CANCELLED: 'CANCELLED',
});

test('ErrorCodes exposes exactly the seven frozen codes', () => {
  assert.ok(Object.isFrozen(ErrorCodes));
  assert.deepEqual(Object.keys(ErrorCodes), Object.keys(EXPECTED_CODES));
  assert.deepEqual(ErrorCodes, EXPECTED_CODES);
  for (const [key, value] of Object.entries(EXPECTED_CODES)) {
    assert.equal(ErrorCodes[key], value);
    assert.equal(typeof ErrorCodes[key], 'string');
  }
});

test('CodexFleetError has the expected prototype, name, code and message', () => {
  const err = new CodexFleetError(ErrorCodes.INPUT, 'bad input');
  assert.ok(err instanceof Error);
  assert.ok(err instanceof CodexFleetError);
  assert.equal(err.name, 'CodexFleetError');
  assert.equal(err.code, ErrorCodes.INPUT);
  assert.equal(err.message, 'bad input');
  assert.equal(typeof err.stack, 'string');
  assert.equal(err.cause, undefined);
  assert.equal('cause' in err, false);
  assert.equal('details' in err, false);
});

test('CodexFleetError keeps arbitrary codes plus cause and details options', () => {
  const cause = new Error('root cause');
  const details = { exitCode: 1, taskId: 't1' };
  const err = new CodexFleetError(ErrorCodes.CODEX, 'upstream failed', { cause, details });
  assert.equal(err.code, ErrorCodes.CODEX);
  assert.equal(err.message, 'upstream failed');
  assert.equal(err.cause, cause);
  assert.equal(err.details, details);
  assert.equal('cause' in err, true);
  // Options that are not objects are ignored instead of throwing.
  const ignored = new CodexFleetError('CUSTOM_CODE', 'custom', 'not-an-object');
  assert.equal(ignored.code, 'CUSTOM_CODE');
  assert.equal(ignored.cause, undefined);
  assert.equal('details' in ignored, false);
});

test('CodexFleetError constructor folds ANSI, control characters and newlines into one line', () => {
  const err = new CodexFleetError(
    ErrorCodes.INPUT,
    '\u001b[31mline1\u001b[0m\nline2\r\n\tline3\u0000\u0007end',
  );
  assert.equal(err.message, 'line1 line2 line3 end');
  assert.equal(/[\u0000-\u001f\u007f]/.test(err.message), false);
  assert.equal(err.message.includes('\n'), false);
});

test('CodexFleetError constructor truncates overlong messages to <= 500 characters', () => {
  const exact = new CodexFleetError(ErrorCodes.INPUT, 'y'.repeat(500));
  assert.equal(exact.message.length, 500);
  assert.equal(exact.message, 'y'.repeat(500));

  const over = new CodexFleetError(ErrorCodes.INPUT, 'x'.repeat(800));
  assert.equal(over.message.length, 500);
  assert.equal(over.message, 'x'.repeat(499) + '…');

  const justOver = new CodexFleetError(ErrorCodes.INPUT, 'z'.repeat(501));
  assert.equal(justOver.message.length, 500);
  assert.equal(justOver.message, 'z'.repeat(499) + '…');

  // A surrogate pair at the truncation boundary is never split.
  const withEmoji = new CodexFleetError(ErrorCodes.INPUT, 'a'.repeat(498) + '😀' + 'b'.repeat(50));
  assert.ok(withEmoji.message.length <= 500);
  assert.equal(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
      withEmoji.message,
    ),
    false,
  );
});

test('CodexFleetError constructor falls back for empty or non-string messages', () => {
  assert.equal(new CodexFleetError(ErrorCodes.TIMEOUT, '').message, '操作失败');
  assert.equal(new CodexFleetError(ErrorCodes.TIMEOUT, '   \n\t ').message, '操作失败');
  assert.equal(new CodexFleetError(ErrorCodes.TIMEOUT, undefined).message, '操作失败');
  assert.equal(new CodexFleetError(ErrorCodes.TIMEOUT, null).message, '操作失败');
  assert.equal(new CodexFleetError(ErrorCodes.TIMEOUT, 123).message, '操作失败');
  assert.equal(new CodexFleetError(ErrorCodes.TIMEOUT, { message: 'x' }).message, '操作失败');
});

test('CodexFleetError constructor redacts secret-looking values', () => {
  const err = new CodexFleetError(
    ErrorCodes.CODEX,
    'request failed: Authorization: Bearer super-secret-token and api_key=sk-live-abcdef123456',
  );
  assert.equal(err.message.includes('super-secret-token'), false);
  assert.equal(err.message.includes('sk-live-abcdef123456'), false);
  assert.match(err.message, /\[REDACTED\]/);
  assert.ok(err.message.length <= 500);
  assert.equal(err.message.includes('\n'), false);
});

test('invariant returns the condition when truthy and does not throw', () => {
  assert.equal(invariant(true, ErrorCodes.INPUT, 'ok'), true);
  assert.equal(invariant(42, ErrorCodes.INPUT, 'ok'), 42);
  const object = {};
  assert.equal(invariant(object, ErrorCodes.INPUT, 'ok'), object);
});

test('invariant throws CodexFleetError for falsy conditions', () => {
  for (const condition of [false, 0, '', null, undefined, NaN]) {
    let thrown;
    try {
      invariant(condition, ErrorCodes.STATE, 'state is missing');
    } catch (error) {
      thrown = error;
    }
    assert.ok(thrown instanceof CodexFleetError, 'expected CodexFleetError');
    assert.equal(thrown.name, 'CodexFleetError');
    assert.equal(thrown.code, ErrorCodes.STATE);
    assert.equal(thrown.message, 'state is missing');
  }
});

test('invariant uses a default message and sanitizes supplied messages', () => {
  let missing;
  try {
    invariant(false, ErrorCodes.STATE);
  } catch (error) {
    missing = error;
  }
  assert.ok(missing instanceof CodexFleetError);
  assert.equal(missing.message, '不变量被违反');

  let multiline;
  try {
    invariant(false, ErrorCodes.INPUT, 'first line\nsecond line');
  } catch (error) {
    multiline = error;
  }
  assert.ok(multiline instanceof CodexFleetError);
  assert.equal(multiline.message, 'first line second line');
});

test('toFailure maps CodexFleetError to exactly {ok:false, code, message}', () => {
  const err = new CodexFleetError(ErrorCodes.NOT_FOUND, 'job not found: job-abc123');
  const failure = toFailure(err);
  assert.deepEqual(failure, {
    ok: false,
    code: ErrorCodes.NOT_FOUND,
    message: 'job not found: job-abc123',
  });
  assert.deepEqual(Object.keys(failure), ['ok', 'code', 'message']);
  assert.equal(failure.ok, false);
});

test('toFailure never exposes stack, cause or details', () => {
  const cause = new Error('TOP_SECRET_CAUSE_TEXT');
  const err = new CodexFleetError(ErrorCodes.CODEX, 'safe explanation', {
    cause,
    details: { token: 'TOP_SECRET_DETAIL_TEXT', exitCode: 7 },
  });
  const failure = toFailure(err);
  assert.deepEqual(failure, {
    ok: false,
    code: ErrorCodes.CODEX,
    message: 'safe explanation',
  });
  assert.deepEqual(Object.keys(failure), ['ok', 'code', 'message']);
  assert.equal('stack' in failure, false);
  assert.equal('cause' in failure, false);
  assert.equal('details' in failure, false);
  assert.equal(JSON.stringify(failure).includes('TOP_SECRET'), false);
});

test('toFailure maps generic errors to the CODEX fallback and honors a custom fallback', () => {
  const failure = toFailure(new TypeError('unexpected crash'));
  assert.deepEqual(failure, { ok: false, code: ErrorCodes.CODEX, message: 'unexpected crash' });
  const timedOut = toFailure(new Error('took too long'), ErrorCodes.TIMEOUT);
  assert.deepEqual(timedOut, { ok: false, code: ErrorCodes.TIMEOUT, message: 'took too long' });
  const badFallback = toFailure(new Error('still bad'), 'NOT_A_CODE');
  assert.deepEqual(badFallback, { ok: false, code: ErrorCodes.CODEX, message: 'still bad' });
});

test('toFailure maps plain failure-like objects and falls back for unknown codes', () => {
  assert.deepEqual(toFailure({ code: 'INPUT', message: 'bad arg\nline2' }), {
    ok: false,
    code: ErrorCodes.INPUT,
    message: 'bad arg line2',
  });
  assert.deepEqual(toFailure({ code: 'ENOENT', message: 'missing file' }), {
    ok: false,
    code: ErrorCodes.CODEX,
    message: 'missing file',
  });
  assert.deepEqual(toFailure({ ok: false, code: ErrorCodes.STATE, message: 'corrupt' }), {
    ok: false,
    code: ErrorCodes.STATE,
    message: 'corrupt',
  });
  assert.deepEqual(toFailure({ code: 7, message: 'weird' }), {
    ok: false,
    code: ErrorCodes.CODEX,
    message: 'weird',
  });
});

test('toFailure handles non-error throws safely', () => {
  const fallback = { ok: false, code: ErrorCodes.CODEX, message: '操作失败' };
  assert.deepEqual(toFailure(null), fallback);
  assert.deepEqual(toFailure(undefined), fallback);
  assert.deepEqual(toFailure(42), fallback);
  assert.deepEqual(toFailure(true), fallback);
  assert.deepEqual(toFailure({}), fallback);
  assert.deepEqual(toFailure({ message: '' }), fallback);
  assert.deepEqual(toFailure({ message: 123 }), fallback);
  assert.deepEqual(toFailure(new Error('')), fallback);
  assert.deepEqual(toFailure('plain string boom\nsecond line'), {
    ok: false,
    code: ErrorCodes.CODEX,
    message: 'plain string boom second line',
  });
});

test('toFailure sanitizes and truncates long messages to <= 500 characters', () => {
  const huge = new Error('prefix \n ' + 'a'.repeat(2000));
  const failure = toFailure(huge);
  assert.equal(failure.message.length, 500);
  assert.equal(failure.message.includes('\n'), false);
  assert.equal(failure.message.endsWith('…'), true);
  assert.ok(failure.message.startsWith('prefix a'));

  const controls = toFailure(new Error('\u001b[31mred\u001b[0m\ttext\u0007more'));
  assert.equal(controls.message, 'red text more');
});

test('toFailure redacts bearer tokens, api keys, sk keys, passwords and assignments', () => {
  const samples = [
    'Authorization: Bearer super-secret-token',
    'api_key=sk-live-abcdef123456',
    'standalone sk-proj-1234567890abcdef leaked',
    'password: hunter2, token=abc123',
    'OPENAI_API_KEY="sk-abc def ghi"',
    'x-api-key: topsecretvalue',
  ];
  for (const sample of samples) {
    const failure = toFailure(new Error(sample));
    assert.equal(failure.message.includes('super-secret-token'), false, sample);
    assert.equal(failure.message.includes('sk-live-abcdef123456'), false, sample);
    assert.equal(failure.message.includes('sk-proj-1234567890abcdef'), false, sample);
    assert.equal(failure.message.includes('hunter2'), false, sample);
    assert.equal(failure.message.includes('abc123'), false, sample);
    assert.equal(failure.message.includes('sk-abc def ghi'), false, sample);
    assert.equal(failure.message.includes('topsecretvalue'), false, sample);
    assert.match(failure.message, /\[REDACTED\]/);
    assert.ok(failure.message.length <= 500);
    assert.equal(/[\r\n]/.test(failure.message), false);
  }
});

test('toFailure preserves ordinary messages and paths', () => {
  assert.equal(
    toFailure(new CodexFleetError(ErrorCodes.NOT_FOUND, 'job not found: job-abc123')).message,
    'job not found: job-abc123',
  );
  const pathMessage = 'rollout missing: /root/.codex/sessions/2026/12/14/rollout-abc.jsonl';
  assert.equal(toFailure(new Error(pathMessage)).message, pathMessage);
  assert.equal(
    toFailure(new Error("codex exited with code 2: invalid sandbox 'bogus'")).message,
    "codex exited with code 2: invalid sandbox 'bogus'",
  );
});

test('toFailure falls back when a CodexFleetError carries an unknown code', () => {
  const err = new CodexFleetError('BOGUS', 'weird failure');
  assert.deepEqual(toFailure(err), {
    ok: false,
    code: ErrorCodes.CODEX,
    message: 'weird failure',
  });
  assert.deepEqual(toFailure(err, ErrorCodes.TIMEOUT), {
    ok: false,
    code: ErrorCodes.TIMEOUT,
    message: 'weird failure',
  });
});

test('toFailure result is a fresh plain object on every call', () => {
  const err = new CodexFleetError(ErrorCodes.STATE, 'state updated');
  const a = toFailure(err);
  const b = toFailure(err);
  assert.notEqual(a, b);
  a.message = 'mutated';
  assert.equal(b.message, 'state updated');
  assert.equal(err.message, 'state updated');
});
