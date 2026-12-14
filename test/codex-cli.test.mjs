import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  SANDBOX_MODES,
  buildExecArgs,
  buildResumeArgs,
  parseCodexJsonl,
  runCodex,
  executeCodexTask,
} from '../lib/codex-cli.mjs';
import { CodexFleetError, ErrorCodes } from '../lib/errors.mjs';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SUCCESS_USAGE_RAW = {
  input_tokens: 1000,
  cached_input_tokens: 200,
  cache_write_input_tokens: 50,
  output_tokens: 30,
  reasoning_output_tokens: 10,
};

function errorWarning(message, id = 'item_err') {
  return { type: 'item.completed', item: { id, type: 'error', message } };
}

function successStream({
  threadId = '019a-thread-1',
  finalText = '最终答案',
  usage = SUCCESS_USAGE_RAW,
  includeThreadStarted = true,
} = {}) {
  const lines = [];
  if (includeThreadStarted) lines.push(JSON.stringify({ type: 'thread.started', thread_id: threadId }));
  lines.push(
    JSON.stringify({ type: 'turn.started' }),
    JSON.stringify(errorWarning('Unrecognized config settings: features.foo', 'item_0')),
    'stray non-json line: warning text',
    JSON.stringify(errorWarning('Model metadata fallback to default', 'item_1')),
    '',
    JSON.stringify({ type: 'item.started', item: { id: 'item_2', type: 'reasoning', text: 'thinking' } }),
    JSON.stringify({ type: 'item.completed', item: { id: 'item_2', type: 'reasoning', text: 'thinking' } }),
    JSON.stringify({ type: 'item.started', item: { id: 'item_3', type: 'agent_message', text: '先给一版' } }),
    JSON.stringify({ type: 'item.completed', item: { id: 'item_3', type: 'agent_message', text: '先给一版' } }),
    JSON.stringify(errorWarning('third config warning', 'item_4')),
    JSON.stringify({
      type: 'item.completed',
      item: { id: 'item_5', type: 'command_execution', command: 'ls', aggregated_output: 'a\nb', exit_code: 0 },
    }),
    JSON.stringify({ type: 'item.completed', item: { id: 'item_6', type: 'agent_message', text: finalText } }),
    JSON.stringify({ type: 'turn.completed', usage }),
  );
  return lines.join('\n') + '\n';
}

const SUCCESS_VALID_EVENT_COUNT = 12;

const INVALID_MODEL_MESSAGE = 'unexpected status 400 Bad Request: The model gpt-nope does not exist';

function invalidModelStream({ threadId = '019a-thread-bad', message = INVALID_MODEL_MESSAGE } = {}) {
  return [
    JSON.stringify({ type: 'thread.started', thread_id: threadId }),
    JSON.stringify(errorWarning('Unrecognized config settings: foo', 'item_0')),
    JSON.stringify({ type: 'error', message }),
    JSON.stringify({ type: 'turn.failed', error: { message } }),
  ].join('\n') + '\n';
}

function tick() {
  return new Promise((resolve) => setImmediate(resolve));
}

function keepAlive() {
  const timer = setInterval(() => {}, 1000);
  return () => clearInterval(timer);
}

/**
 * Build an injectable spawn(bin,args,options) that creates an EventEmitter child
 * with PassThrough stdio streams; nothing is ever really spawned.
 */
function fakeSpawn(behavior = {}) {
  const state = {
    calls: [],
    stdinChunks: [],
    stdinEnded: false,
    kills: [],
    child: null,
  };

  const spawnImpl = (bin, args, options) => {
    state.calls.push({ bin, args: [...(args ?? [])], options });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.killed = false;

    const originalEnd = child.stdin.end.bind(child.stdin);
    child.stdin.end = (...endArgs) => {
      state.stdinEnded = true;
      return originalEnd(...endArgs);
    };
    child.stdin.on('data', (chunk) => state.stdinChunks.push(String(chunk)));

    child.kill = (signal) => {
      state.kills.push(signal);
      child.killed = true;
      if (behavior.onKill) {
        behavior.onKill(signal, child, state);
      } else {
        process.nextTick(() => {
          child.stdout.end();
          child.stderr.end();
          child.emit('exit', null, signal);
          child.emit('close', null, signal);
        });
      }
      return true;
    };
    state.child = child;

    if (behavior.spawnError) {
      process.nextTick(() => child.emit('error', behavior.spawnError));
    } else if (behavior.launch) {
      behavior.launch(child, state);
    } else {
      const finish = () => {
        if (behavior.stderr) child.stderr.write(behavior.stderr);
        if (behavior.stdout) child.stdout.write(behavior.stdout);
        child.stdout.end();
        child.stderr.end();
        setImmediate(() => {
          const code = behavior.exitCode === undefined ? 0 : behavior.exitCode;
          const signal = behavior.signal ?? null;
          child.emit('exit', code, signal);
          child.emit('close', code, signal);
        });
      };
      if (behavior.delayMs > 0) setTimeout(finish, behavior.delayMs);
      else process.nextTick(finish);
    }
    return child;
  };

  return { spawnImpl, state };
}

function isInputError(err) {
  assert.ok(err instanceof CodexFleetError, 'expected CodexFleetError');
  assert.equal(err.code, ErrorCodes.INPUT);
  return true;
}

// ---------------------------------------------------------------------------
// SANDBOX_MODES and argv construction
// ---------------------------------------------------------------------------

test('SANDBOX_MODES exposes exactly the three codex sandbox modes and is frozen', () => {
  assert.deepEqual(SANDBOX_MODES, [
    'read-only',
    'workspace-write',
    'dangerously-bypass-approvals-and-sandbox',
  ]);
  assert.ok(Object.isFrozen(SANDBOX_MODES));
});

test('buildExecArgs builds minimal fresh-run argv', () => {
  const args = buildExecArgs({ cwd: '/tmp/work', sandbox: 'read-only' });
  assert.deepEqual(args, [
    '-C', '/tmp/work',
    '-s', 'read-only',
    'exec', '--json', '--skip-git-repo-check', '-',
  ]);
});

test('buildExecArgs includes model, effort and output schema in order', () => {
  const args = buildExecArgs({
    cwd: '/tmp/work',
    sandbox: 'workspace-write',
    model: 'gpt-5.1-codex',
    reasoningEffort: 'high',
    outputSchemaPath: '/tmp/schema.json',
  });
  assert.deepEqual(args, [
    '-C', '/tmp/work',
    '-s', 'workspace-write',
    '-m', 'gpt-5.1-codex',
    '-c', 'model_reasoning_effort="high"',
    'exec', '--json', '--skip-git-repo-check',
    '--output-schema', '/tmp/schema.json',
    '-',
  ]);
});

test('buildExecArgs omits empty optional model/effort/schema', () => {
  const args = buildExecArgs({
    cwd: '/tmp/work',
    sandbox: 'read-only',
    model: '',
    reasoningEffort: '',
    outputSchemaPath: '',
  });
  assert.deepEqual(args, [
    '-C', '/tmp/work',
    '-s', 'read-only',
    'exec', '--json', '--skip-git-repo-check', '-',
  ]);
  assert.ok(!args.includes('-m'));
  assert.ok(!args.includes('-c'));
  assert.ok(!args.includes('--output-schema'));
});

test('buildResumeArgs builds resume argv and forwards model/effort', () => {
  assert.deepEqual(
    buildResumeArgs({ cwd: '/tmp/work', sandbox: 'read-only', threadId: '019a-thread-1' }),
    [
      '-C', '/tmp/work',
      '-s', 'read-only',
      'exec', 'resume', '019a-thread-1',
      '--json', '--skip-git-repo-check', '-',
    ],
  );
  assert.deepEqual(
    buildResumeArgs({
      cwd: '/tmp/work',
      sandbox: 'dangerously-bypass-approvals-and-sandbox',
      model: 'gpt-5.1-codex',
      reasoningEffort: 'medium',
      threadId: '019a-thread-1',
    }),
    [
      '-C', '/tmp/work',
      '-s', 'dangerously-bypass-approvals-and-sandbox',
      '-m', 'gpt-5.1-codex',
      '-c', 'model_reasoning_effort="medium"',
      'exec', 'resume', '019a-thread-1',
      '--json', '--skip-git-repo-check', '-',
    ],
  );
});

test('arg builders reject invalid cwd, sandbox and missing threadId as INPUT errors', () => {
  for (const sandbox of ['yolo', 'workspace_write', '', undefined, null, 7]) {
    assert.throws(() => buildExecArgs({ cwd: '/tmp/work', sandbox }), isInputError);
    assert.throws(() => buildResumeArgs({ cwd: '/tmp/work', sandbox, threadId: 't' }), isInputError);
  }
  assert.throws(() => buildExecArgs({ cwd: '', sandbox: 'read-only' }), isInputError);
  assert.throws(() => buildExecArgs({ cwd: '   ', sandbox: 'read-only' }), isInputError);
  assert.throws(() => buildExecArgs({ sandbox: 'read-only' }), isInputError);
  assert.throws(() => buildResumeArgs({ cwd: '/tmp/work', sandbox: 'read-only' }), isInputError);
  assert.throws(() => buildResumeArgs({ cwd: '/tmp/work', sandbox: 'read-only', threadId: '  ' }), isInputError);
});

// ---------------------------------------------------------------------------
// parseCodexJsonl
// ---------------------------------------------------------------------------

test('parseCodexJsonl parses the success stream: tolerates junk, keeps error items as warnings', () => {
  const stdout = successStream();
  const parsed = parseCodexJsonl(stdout);
  assert.equal(parsed.threadId, '019a-thread-1');
  assert.equal(parsed.finalText, '最终答案');
  assert.equal(parsed.completed, true);
  assert.equal(parsed.turnFailed, false);
  assert.equal(parsed.error, null);
  assert.deepEqual(parsed.warnings, [
    'Unrecognized config settings: features.foo',
    'Model metadata fallback to default',
    'third config warning',
  ]);
  assert.equal(parsed.warnings.length, 3);
  assert.equal(parsed.events.length, SUCCESS_VALID_EVENT_COUNT);
  assert.ok(parsed.events.every((e) => e && typeof e === 'object' && !Array.isArray(e)));
  assert.deepEqual(parsed.usage, {
    inputTokens: 750,
    cachedInputTokens: 200,
    cacheWriteInputTokens: 50,
    outputTokens: 30,
    reasoningOutputTokens: 10,
  });
});

test('parseCodexJsonl finalText is the last item.completed agent_message', () => {
  const stdout = [
    JSON.stringify({ type: 'thread.started', thread_id: 't-1' }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'first' } }),
    JSON.stringify({ type: 'item.started', item: { type: 'agent_message', text: 'started-only' } }),
    JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'second' } }),
    JSON.stringify({ type: 'turn.completed', usage: SUCCESS_USAGE_RAW }),
  ].join('\n');
  const parsed = parseCodexJsonl(stdout);
  assert.equal(parsed.finalText, 'second');
  assert.equal(parsed.completed, true);
});

test('parseCodexJsonl returns safe defaults for empty, blank or non-JSON stdout', () => {
  for (const input of ['', '\n\n', 'not json\n{bad json\n123\n"x"\n[1,2]\n', null, undefined]) {
    const parsed = parseCodexJsonl(input);
    assert.deepEqual(parsed, {
      events: [],
      threadId: null,
      finalText: '',
      usage: null,
      warnings: [],
      error: null,
      turnFailed: false,
      completed: false,
    });
  }
});

test('parseCodexJsonl records turn.failed and top-level error without turn.completed', () => {
  const parsed = parseCodexJsonl(invalidModelStream());
  assert.equal(parsed.threadId, '019a-thread-bad');
  assert.equal(parsed.completed, false);
  assert.equal(parsed.turnFailed, true);
  assert.equal(parsed.error, INVALID_MODEL_MESSAGE);
  assert.deepEqual(parsed.warnings, ['Unrecognized config settings: foo']);
  assert.equal(parsed.finalText, '');
  assert.equal(parsed.usage, null);
});

test('parseCodexJsonl captures a top-level error event even without turn.failed', () => {
  const stdout = [
    JSON.stringify({ type: 'thread.started', thread_id: 't-err' }),
    JSON.stringify({ type: 'error', message: 'stream exploded' }),
  ].join('\n');
  const parsed = parseCodexJsonl(stdout);
  assert.equal(parsed.error, 'stream exploded');
  assert.equal(parsed.completed, false);
  assert.equal(parsed.turnFailed, false);
});

test('parseCodexJsonl normalizes usage: cache subtraction, clamping and missing usage', () => {
  const clamped = parseCodexJsonl(
    JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 100, cached_input_tokens: 150, cache_write_input_tokens: 25, output_tokens: 10, reasoning_output_tokens: 5 },
    }),
  );
  assert.deepEqual(clamped.usage, {
    inputTokens: 0,
    cachedInputTokens: 150,
    cacheWriteInputTokens: 25,
    outputTokens: 10,
    reasoningOutputTokens: 5,
  });

  const partial = parseCodexJsonl(
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 3 } }),
  );
  assert.deepEqual(partial.usage, {
    inputTokens: 12,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 3,
    reasoningOutputTokens: 0,
  });

  const noUsage = parseCodexJsonl(JSON.stringify({ type: 'turn.completed' }));
  assert.equal(noUsage.completed, true);
  assert.equal(noUsage.usage, null);
});

test('parseCodexJsonl tolerates CRLF line endings', () => {
  const stdout = successStream().replace(/\n/g, '\r\n');
  const parsed = parseCodexJsonl(stdout);
  assert.equal(parsed.threadId, '019a-thread-1');
  assert.equal(parsed.completed, true);
  assert.equal(parsed.finalText, '最终答案');
});

// ---------------------------------------------------------------------------
// runCodex
// ---------------------------------------------------------------------------

test('runCodex spawns with codexBin/args/options, writes and ends stdin, collects stdout/stderr', async () => {
  const fake = fakeSpawn({ stdout: 'stdout-data', stderr: 'stderr-data', exitCode: 0 });
  const result = await runCodex({
    args: ['-C', '/tmp/work', 'exec', '--json', '-'],
    stdin: 'the prompt',
    timeoutMs: 1000,
    codexBin: '/usr/local/bin/codex-test',
    spawnImpl: fake.spawnImpl,
    cwd: '/tmp/work',
    env: { FOO: 'bar' },
  });
  await tick();
  assert.equal(fake.state.calls.length, 1);
  const call = fake.state.calls[0];
  assert.equal(call.bin, '/usr/local/bin/codex-test');
  assert.deepEqual(call.args, ['-C', '/tmp/work', 'exec', '--json', '-']);
  assert.equal(call.options.cwd, '/tmp/work');
  assert.deepEqual(call.options.env, { FOO: 'bar' });
  assert.deepEqual(call.options.stdio, ['pipe', 'pipe', 'pipe']);
  assert.equal(fake.state.stdinEnded, true);
  assert.equal(fake.state.stdinChunks.join(''), 'the prompt');
  assert.deepEqual(result, {
    exitCode: 0,
    signal: null,
    stdout: 'stdout-data',
    stderr: 'stderr-data',
    timedOut: false,
    spawnError: null,
  });
  assert.deepEqual(fake.state.kills, []);
});

test('runCodex supports undefined stdin (still ends stdin) and default cwd/env options', async () => {
  const fake = fakeSpawn({ stdout: '', stderr: '', exitCode: 0 });
  const result = await runCodex({ args: ['exec', '-'], stdin: undefined, spawnImpl: fake.spawnImpl });
  assert.equal(result.exitCode, 0);
  assert.equal(fake.state.stdinEnded, true);
  assert.equal(fake.state.stdinChunks.join(''), '');
  assert.equal('cwd' in fake.state.calls[0].options, false);
  assert.equal('env' in fake.state.calls[0].options, false);
  assert.equal(fake.state.calls[0].bin, 'codex');
});

test('runCodex truncates retained stdout at maxStdoutBytes', async () => {
  const fake = fakeSpawn({ stdout: 'abcdefghijklmnopqrstuvwxyz', exitCode: 0 });
  const result = await runCodex({
    args: ['exec', '-'],
    stdin: '',
    spawnImpl: fake.spawnImpl,
    maxStdoutBytes: 10,
  });
  assert.equal(result.stdout, 'abcdefghij');
});

test('runCodex resolves spawnError on the child error event', async () => {
  const fake = fakeSpawn({ spawnError: new Error('spawn codex ENOENT') });
  const result = await runCodex({ args: ['exec', '-'], stdin: 'x', timeoutMs: 1000, spawnImpl: fake.spawnImpl });
  assert.equal(result.exitCode, null);
  assert.equal(result.signal, null);
  assert.equal(result.timedOut, false);
  assert.equal(result.spawnError, 'spawn codex ENOENT');
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  assert.deepEqual(fake.state.kills, []);
});

test('runCodex converts a synchronous spawnImpl throw into spawnError', async () => {
  const result = await runCodex({
    args: ['exec', '-'],
    stdin: 'x',
    timeoutMs: 1000,
    spawnImpl: () => {
      throw new Error('boom on spawn');
    },
  });
  assert.equal(result.spawnError, 'boom on spawn');
  assert.equal(result.exitCode, null);
  assert.equal(result.timedOut, false);
});

test('runCodex timeout sends SIGTERM then SIGKILL after the grace delay', async () => {
  const stop = keepAlive();
  try {
    const fake = fakeSpawn({
      launch: () => { /* uncooperative child: ignores SIGTERM */ },
      onKill: (signal, child) => {
        if (signal === 'SIGKILL') {
          process.nextTick(() => {
            child.stdout.end();
            child.stderr.end();
            child.emit('exit', null, 'SIGKILL');
            child.emit('close', null, 'SIGKILL');
          });
        }
      },
    });
    const started = Date.now();
    const result = await runCodex({
      args: ['exec', '-'],
      stdin: 'x',
      timeoutMs: 20,
      spawnImpl: fake.spawnImpl,
    });
    const elapsed = Date.now() - started;
    assert.deepEqual(fake.state.kills, ['SIGTERM', 'SIGKILL']);
    assert.equal(result.timedOut, true);
    assert.equal(result.exitCode, null);
    assert.equal(result.signal, 'SIGKILL');
    assert.equal(result.spawnError, null);
    assert.ok(elapsed >= 200, `expected the SIGKILL grace delay to elapse, got ${elapsed}ms`);
  } finally {
    stop();
  }
});

test('runCodex clears the timeout timer after a normal close', async () => {
  const fake = fakeSpawn({ stdout: 'quick and fine', exitCode: 0, delayMs: 5 });
  const result = await runCodex({
    args: ['exec', '-'],
    stdin: 'x',
    timeoutMs: 25,
    spawnImpl: fake.spawnImpl,
  });
  // Wait well past the timeout window: a stale timer would have called kill().
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(result.timedOut, false);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, 'quick and fine');
  assert.deepEqual(fake.state.kills, []);
});

// ---------------------------------------------------------------------------
// executeCodexTask
// ---------------------------------------------------------------------------

test('executeCodexTask success: exec args, prompt on stdin, completed result with warnings/usage/duration', async () => {
  const fake = fakeSpawn({
    stdout: successStream(),
    stderr: 'some stderr noise\n',
    exitCode: 0,
  });
  const prompt = '请修复 bug\n第二行';
  let nowCalls = 0;
  const now = () => {
    nowCalls += 1;
    return nowCalls === 1 ? 5000 : 5123;
  };
  const result = await executeCodexTask({
    prompt,
    cwd: '/tmp/work',
    sandbox: 'workspace-write',
    model: 'gpt-5.1-codex',
    reasoningEffort: 'high',
    timeoutMs: 5000,
    codexBin: '/opt/codex-test',
    spawnImpl: fake.spawnImpl,
    now,
  });
  await tick();

  assert.equal(fake.state.calls.length, 1);
  const call = fake.state.calls[0];
  assert.equal(call.bin, '/opt/codex-test');
  assert.deepEqual(call.args, buildExecArgs({
    cwd: '/tmp/work',
    sandbox: 'workspace-write',
    model: 'gpt-5.1-codex',
    reasoningEffort: 'high',
  }));
  assert.equal(fake.state.stdinEnded, true);
  assert.equal(fake.state.stdinChunks.join(''), prompt);

  assert.deepEqual(Object.keys(result).sort(), [
    'durationMs',
    'error',
    'events',
    'exitCode',
    'finalText',
    'ok',
    'signal',
    'status',
    'stderrTail',
    'threadId',
    'timedOut',
    'usage',
    'warnings',
  ]);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.exitCode, 0);
  assert.equal(result.signal, null);
  assert.equal(result.timedOut, false);
  assert.equal(result.threadId, '019a-thread-1');
  assert.equal(result.finalText, '最终答案');
  assert.deepEqual(result.usage, {
    inputTokens: 750,
    cachedInputTokens: 200,
    cacheWriteInputTokens: 50,
    outputTokens: 30,
    reasoningOutputTokens: 10,
  });
  assert.deepEqual(result.warnings, [
    'Unrecognized config settings: features.foo',
    'Model metadata fallback to default',
    'third config warning',
  ]);
  assert.equal(result.error, null);
  assert.equal(result.events.length, SUCCESS_VALID_EVENT_COUNT);
  assert.equal(result.stderrTail, 'some stderr noise\n');
  assert.equal(result.durationMs, 123);
  assert.equal(nowCalls, 2);
});

test('executeCodexTask forwards outputSchemaPath into exec args', async () => {
  const fake = fakeSpawn({ stdout: successStream(), exitCode: 0 });
  const result = await executeCodexTask({
    prompt: 'schema task',
    cwd: '/tmp/work',
    sandbox: 'read-only',
    outputSchemaPath: '/tmp/schema.json',
    timeoutMs: 1000,
    spawnImpl: fake.spawnImpl,
  });
  assert.equal(result.ok, true);
  const args = fake.state.calls[0].args;
  assert.deepEqual(args, buildExecArgs({
    cwd: '/tmp/work',
    sandbox: 'read-only',
    outputSchemaPath: '/tmp/schema.json',
  }));
  const schemaIndex = args.indexOf('--output-schema');
  assert.ok(schemaIndex > args.indexOf('exec'));
  assert.equal(args[schemaIndex + 1], '/tmp/schema.json');
});

test('executeCodexTask invalid model stream: exit 1 + turn.failed -> failed, not completed', async () => {
  const fake = fakeSpawn({
    stdout: invalidModelStream(),
    stderr: 'Error: model not found\n',
    exitCode: 1,
  });
  let t = 1000;
  const now = () => {
    const value = t;
    t += 50;
    return value;
  };
  const result = await executeCodexTask({
    prompt: 'do something',
    cwd: '/tmp/work',
    sandbox: 'read-only',
    model: 'gpt-nope',
    timeoutMs: 5000,
    spawnImpl: fake.spawnImpl,
    now,
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.exitCode, 1);
  assert.equal(result.signal, null);
  assert.equal(result.timedOut, false);
  assert.equal(result.threadId, '019a-thread-bad');
  assert.equal(result.finalText, '');
  assert.equal(result.usage, null);
  assert.deepEqual(result.warnings, ['Unrecognized config settings: foo']);
  assert.equal(result.error, INVALID_MODEL_MESSAGE);
  assert.equal(result.stderrTail, 'Error: model not found\n');
  assert.equal(result.durationMs, 50);
  assert.equal(result.events.length, 4);
});

test('executeCodexTask resume success builds resume argv and preserves threadId', async () => {
  const stdout = [
    JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: '继续完成' } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } }),
  ].join('\n') + '\n';
  const fake = fakeSpawn({ stdout, exitCode: 0 });
  const result = await executeCodexTask({
    prompt: 'follow up',
    threadId: '019a-thread-1',
    cwd: '/tmp/work',
    sandbox: 'read-only',
    model: 'gpt-5.1-codex',
    reasoningEffort: 'low',
    timeoutMs: 5000,
    spawnImpl: fake.spawnImpl,
  });
  assert.deepEqual(fake.state.calls[0].args, buildResumeArgs({
    cwd: '/tmp/work',
    sandbox: 'read-only',
    model: 'gpt-5.1-codex',
    reasoningEffort: 'low',
    threadId: '019a-thread-1',
  }));
  assert.equal(fake.state.calls[0].args.includes('resume'), true);
  assert.equal(fake.state.calls[0].args.includes('exec'), true);
  assert.equal(result.ok, true);
  assert.equal(result.status, 'completed');
  assert.equal(result.threadId, '019a-thread-1');
  assert.equal(result.finalText, '继续完成');
  assert.deepEqual(result.usage, {
    inputTokens: 10,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 2,
    reasoningOutputTokens: 0,
  });
  assert.equal(result.error, null);
});

test('executeCodexTask resume failure with empty stdout surfaces stderr and keeps threadId', async () => {
  const stderr = 'no rollout found for thread id 019a-missing in /root/.codex\n';
  const fake = fakeSpawn({ stdout: '', stderr, exitCode: 1 });
  const result = await executeCodexTask({
    prompt: 'continue please',
    threadId: '019a-missing',
    cwd: '/tmp/work',
    sandbox: 'read-only',
    timeoutMs: 5000,
    spawnImpl: fake.spawnImpl,
  });
  assert.deepEqual(fake.state.calls[0].args, buildResumeArgs({
    cwd: '/tmp/work',
    sandbox: 'read-only',
    threadId: '019a-missing',
  }));
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.exitCode, 1);
  assert.equal(result.timedOut, false);
  assert.equal(result.threadId, '019a-missing');
  assert.equal(result.finalText, '');
  assert.equal(result.usage, null);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.events, []);
  assert.equal(result.stderrTail, stderr);
  assert.match(result.error, /no rollout found for thread id 019a-missing/);
});

test('executeCodexTask exit 0 without turn.completed is failed', async () => {
  const stdout = [
    JSON.stringify({ type: 'thread.started', thread_id: '019a-no-turn' }),
    JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'hi' } }),
  ].join('\n') + '\n';
  const fake = fakeSpawn({ stdout, exitCode: 0 });
  const result = await executeCodexTask({
    prompt: 'hello',
    cwd: '/tmp/work',
    sandbox: 'read-only',
    timeoutMs: 1000,
    spawnImpl: fake.spawnImpl,
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.exitCode, 0);
  assert.equal(result.threadId, '019a-no-turn');
  assert.equal(result.finalText, 'hi');
  assert.equal(result.error, 'Codex did not complete a turn');
});

test('executeCodexTask classifies non-zero exit without stderr and signal termination', async () => {
  const fakeExit = fakeSpawn({ stdout: '', stderr: '', exitCode: 2 });
  const failed = await executeCodexTask({
    prompt: 'x',
    cwd: '/tmp/work',
    sandbox: 'read-only',
    timeoutMs: 1000,
    spawnImpl: fakeExit.spawnImpl,
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.exitCode, 2);
  assert.equal(failed.error, 'Codex exited with code 2');

  const fakeSignal = fakeSpawn({ stdout: '', stderr: '', exitCode: null, signal: 'SIGTERM' });
  const terminated = await executeCodexTask({
    prompt: 'x',
    cwd: '/tmp/work',
    sandbox: 'read-only',
    timeoutMs: 1000,
    spawnImpl: fakeSignal.spawnImpl,
  });
  assert.equal(terminated.ok, false);
  assert.equal(terminated.status, 'failed');
  assert.equal(terminated.exitCode, null);
  assert.equal(terminated.signal, 'SIGTERM');
  assert.equal(terminated.timedOut, false);
  assert.equal(terminated.error, 'Codex terminated by signal SIGTERM');
});

test('executeCodexTask timeout -> status timeout, ok false, SIGTERM then SIGKILL', async () => {
  const stop = keepAlive();
  try {
    const fake = fakeSpawn({
      launch: () => { /* hangs until killed */ },
      onKill: (signal, child) => {
        if (signal === 'SIGKILL') {
          process.nextTick(() => {
            child.stdout.end();
            child.stderr.end();
            child.emit('exit', null, 'SIGKILL');
            child.emit('close', null, 'SIGKILL');
          });
        }
      },
    });
    let nowCalls = 0;
    const now = () => {
      nowCalls += 1;
      return nowCalls === 1 ? 100 : 777;
    };
    const result = await executeCodexTask({
      prompt: 'hang',
      cwd: '/tmp/work',
      sandbox: 'read-only',
      timeoutMs: 15,
      spawnImpl: fake.spawnImpl,
      now,
    });
    assert.deepEqual(fake.state.kills, ['SIGTERM', 'SIGKILL']);
    assert.equal(result.ok, false);
    assert.equal(result.status, 'timeout');
    assert.equal(result.timedOut, true);
    assert.equal(result.exitCode, null);
    assert.equal(result.signal, 'SIGKILL');
    assert.equal(result.threadId, null);
    assert.equal(result.finalText, '');
    assert.equal(result.usage, null);
    assert.equal(result.error, 'Codex timed out after 15ms');
    assert.equal(result.durationMs, 677);
  } finally {
    stop();
  }
});

test('executeCodexTask spawn error -> failed with spawnError message', async () => {
  const fake = fakeSpawn({ spawnError: new Error('spawn codex ENOENT') });
  const result = await executeCodexTask({
    prompt: 'x',
    cwd: '/tmp/work',
    sandbox: 'read-only',
    timeoutMs: 1000,
    spawnImpl: fake.spawnImpl,
  });
  assert.equal(result.ok, false);
  assert.equal(result.status, 'failed');
  assert.equal(result.exitCode, null);
  assert.equal(result.signal, null);
  assert.equal(result.timedOut, false);
  assert.equal(result.threadId, null);
  assert.equal(result.finalText, '');
  assert.equal(result.error, 'spawn codex ENOENT');
  assert.deepEqual(result.events, []);
  assert.deepEqual(result.warnings, []);
  assert.equal(result.stderrTail, '');
});

test('executeCodexTask keeps only the last 2000 characters of stderr', async () => {
  const stderr = 'A'.repeat(1200) + 'B'.repeat(1200) + 'TAIL';
  const fake = fakeSpawn({ stdout: '', stderr, exitCode: 1 });
  const result = await executeCodexTask({
    prompt: 'x',
    cwd: '/tmp/work',
    sandbox: 'read-only',
    timeoutMs: 1000,
    spawnImpl: fake.spawnImpl,
  });
  assert.equal(result.stderrTail.length, 2000);
  assert.equal(result.stderrTail, stderr.slice(-2000));
  assert.ok(result.stderrTail.endsWith('TAIL'));
  assert.equal(result.error, result.stderrTail);
});

test('executeCodexTask rejects invalid prompt/sandbox/cwd with CodexFleetError before spawning', async () => {
  const fake = fakeSpawn({ stdout: successStream(), exitCode: 0 });
  await assert.rejects(
    executeCodexTask({ prompt: '', cwd: '/tmp/work', sandbox: 'read-only', spawnImpl: fake.spawnImpl }),
    isInputError,
  );
  await assert.rejects(
    executeCodexTask({ prompt: 'x', cwd: '/tmp/work', sandbox: 'bogus', spawnImpl: fake.spawnImpl }),
    isInputError,
  );
  await assert.rejects(
    executeCodexTask({ prompt: 'x', cwd: '', sandbox: 'read-only', spawnImpl: fake.spawnImpl }),
    isInputError,
  );
  assert.equal(fake.state.calls.length, 0);
});
