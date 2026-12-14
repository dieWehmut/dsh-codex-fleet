import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import dispatcherModule, { createDispatcher } from '../lib/dispatcher.mjs';
import { ErrorCodes, CodexFleetError } from '../lib/errors.mjs';

const TASK_KEYS = [
  'cwd',
  'durationMs',
  'error',
  'exitCode',
  'finalText',
  'finishedAt',
  'model',
  'name',
  'promptChars',
  'promptPreview',
  'reasoningEffort',
  'recordPath',
  'sandbox',
  'signal',
  'startedAt',
  'status',
  'taskId',
  'threadId',
  'usage',
  'warnings',
];

function createSetup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-fleet-dispatcher-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const stateDir = path.join(root, 'state');
  const workA = path.join(root, 'work-a');
  const workB = path.join(root, 'work-b');
  fs.mkdirSync(workA);
  fs.mkdirSync(workB);
  return { root, stateDir, workA, workB };
}

function createLogger() {
  return {
    warnings: [],
    errors: [],
    infos: [],
    warn(...args) {
      this.warnings.push(args.map(String).join(' '));
    },
    error(...args) {
      this.errors.push(args.map(String).join(' '));
    },
    info(...args) {
      this.infos.push(args.map(String).join(' '));
    },
  };
}

function jsonl(...events) {
  return events.map((event) => JSON.stringify(event)).join('\n') + '\n';
}

function successStdout({
  threadId = 'th-1',
  text = 'done',
  usage = { input_tokens: 10, cached_input_tokens: 4, output_tokens: 6, reasoning_output_tokens: 2 },
  warning = null,
} = {}) {
  const events = [
    { type: 'thread.started', thread_id: threadId },
    { type: 'turn.started' },
  ];
  if (warning !== null) {
    events.push({ type: 'item.completed', item: { id: 'w-1', type: 'error', message: warning } });
  }
  events.push({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text } });
  events.push({ type: 'turn.completed', usage });
  return jsonl(...events);
}

function createSpawnHarness(handler) {
  const calls = [];
  const spawnImpl = (bin, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    let input = '';
    child.stdin.on('data', (chunk) => {
      input += chunk.toString('utf8');
    });
    child.stdin.on('error', () => {});
    child.killCalls = [];
    child.finished = false;
    child.getInput = () => input;
    child.kill = (signal) => {
      child.killCalls.push(signal);
      if (typeof child.onKill === 'function') child.onKill(signal);
      return true;
    };
    const call = { bin, args, options, child };
    calls.push(call);
    handler(call, calls.length - 1);
    return child;
  };
  return { spawnImpl, calls };
}

function finishChild(child, { stdout = '', stderr = '', exitCode = 0, signal = null } = {}) {
  if (child.finished) return;
  child.finished = true;
  if (stdout !== '') child.stdout.write(stdout);
  if (stderr !== '') child.stderr.write(stderr);
  child.stdout.end();
  child.stderr.end();
  child.emit('exit', exitCode, signal);
  child.emit('close', exitCode, signal);
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function tick(ms = 0) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, label, timeoutMs = 3000) {
  const started = Date.now();
  for (;;) {
    const value = await predicate();
    if (value) return value;
    if (Date.now() - started > timeoutMs) {
      throw new Error(`timed out waiting for ${label}`);
    }
    await tick(2);
  }
}

async function assertRejectsCode(promise, code, pattern) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof CodexFleetError, `expected CodexFleetError, got ${error}`);
    assert.equal(error.code, code);
    if (pattern !== undefined) assert.match(error.message, pattern);
    return true;
  });
}

function jobFilePath(stateDir, jobId) {
  return path.join(stateDir, 'jobs', `${jobId}.json`);
}

function recordFilePath(stateDir, jobId, taskId) {
  return path.join(stateDir, 'records', `${jobId}-${taskId}.jsonl`);
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('createDispatcher exposes six methods, has no import/creation side effects and rejects bad deps', async (t) => {
  const { stateDir } = createSetup(t);
  assert.equal(typeof createDispatcher, 'function');
  assert.equal(typeof dispatcherModule.createDispatcher, 'function');

  const dispatcher = createDispatcher({ config: { stateDir }, deps: { logger: createLogger() } });
  for (const method of ['dispatch', 'status', 'message', 'read', 'list', 'cancel']) {
    assert.equal(typeof dispatcher[method], 'function', `missing method ${method}`);
  }
  assert.equal(fs.existsSync(stateDir), false);
  assert.deepEqual(await dispatcher.list(), { jobs: [] });
  assert.equal(fs.existsSync(stateDir), false);

  assert.throws(
    () => createDispatcher({ config: { stateDir }, deps: { runCodex: 'nope' } }),
    (error) => error instanceof CodexFleetError && error.code === ErrorCodes.CONFIG,
  );
  assert.throws(
    () => createDispatcher({ config: { stateDir }, deps: { store: { saveJob() {} } } }),
    (error) => error instanceof CodexFleetError && error.code === ErrorCodes.CONFIG,
  );
  assert.throws(
    () => createDispatcher({ config: { stateDir }, deps: { records: 'nope' } }),
    (error) => error instanceof CodexFleetError && error.code === ErrorCodes.CONFIG,
  );
});

test('dispatch runs tasks with per-task overrides, persists job/records and supports read/list', async (t) => {
  const { stateDir, workA, workB } = createSetup(t);
  const logger = createLogger();
  const usageA = {
    input_tokens: 10,
    cached_input_tokens: 4,
    cache_write_input_tokens: 1,
    output_tokens: 6,
    reasoning_output_tokens: 2,
  };
  const harness = createSpawnHarness((call) => {
    const taskDir = call.args[1];
    setImmediate(() => {
      if (taskDir === workA) {
        finishChild(call.child, {
          stdout: successStdout({ threadId: 'th-one', text: 'first answer', usage: usageA }),
          exitCode: 0,
        });
      } else {
        finishChild(call.child, {
          stdout: successStdout({ threadId: 'th-two', text: 'second answer', warning: 'rate limit warning' }),
          exitCode: 0,
        });
      }
    });
  });
  const dispatcher = createDispatcher({
    config: { stateDir },
    deps: { spawnImpl: harness.spawnImpl, logger },
  });

  const job = await dispatcher.dispatch({
    cwd: workB,
    concurrency: 2,
    sandbox: 'read-only',
    model: 'base-model',
    reasoningEffort: 'low',
    timeoutMs: 30000,
    tasks: [
      {
        name: 'alpha',
        prompt: 'do alpha',
        cwd: workA,
        model: 'task-model',
        reasoningEffort: 'high',
        sandbox: 'workspace-write',
        timeoutMs: 15000,
        outputSchemaPath: '/tmp/schema-a.json',
      },
      { name: 'beta', prompt: 'do beta' },
    ],
  });

  assert.match(job.jobId, /^job-[a-z0-9-]{4,64}$/);
  assert.equal(job.kind, 'dispatch');
  assert.equal(job.state, 'completed');
  assert.equal(job.cwd, workB);
  assert.deepEqual(job.options, {
    concurrency: 2,
    timeoutMs: 30000,
    sandbox: 'read-only',
    model: 'base-model',
    reasoningEffort: 'low',
  });
  assert.ok(!Number.isNaN(Date.parse(job.createdAt)));
  assert.ok(!Number.isNaN(Date.parse(job.updatedAt)));
  assert.equal(job.tasks.length, 2);
  assert.deepEqual(Object.keys(job.tasks[0]).sort(), TASK_KEYS);

  const [t1, t2] = job.tasks;
  assert.equal(t1.taskId, 't1');
  assert.equal(t1.name, 'alpha');
  assert.equal(t1.cwd, workA);
  assert.equal(t1.model, 'task-model');
  assert.equal(t1.reasoningEffort, 'high');
  assert.equal(t1.sandbox, 'workspace-write');
  assert.equal(t1.promptChars, 'do alpha'.length);
  assert.equal(t1.promptPreview, 'do alpha');
  assert.equal(t1.status, 'completed');
  assert.equal(t1.threadId, 'th-one');
  assert.ok(!Number.isNaN(Date.parse(t1.startedAt)));
  assert.ok(!Number.isNaN(Date.parse(t1.finishedAt)));
  assert.equal(typeof t1.durationMs, 'number');
  assert.ok(t1.durationMs >= 0);
  assert.equal(t1.exitCode, 0);
  assert.equal(t1.signal, null);
  assert.equal(t1.finalText, 'first answer');
  assert.deepEqual(t1.usage, {
    inputTokens: 5,
    cachedInputTokens: 4,
    cacheWriteInputTokens: 1,
    outputTokens: 6,
    reasoningOutputTokens: 2,
  });
  assert.deepEqual(t1.warnings, []);
  assert.equal(t1.error, null);
  assert.equal(t1.recordPath, recordFilePath(stateDir, job.jobId, 't1'));

  assert.equal(t2.taskId, 't2');
  assert.equal(t2.name, 'beta');
  assert.equal(t2.cwd, workB);
  assert.equal(t2.model, 'base-model');
  assert.equal(t2.reasoningEffort, 'low');
  assert.equal(t2.sandbox, 'read-only');
  assert.equal(t2.status, 'completed');
  assert.equal(t2.threadId, 'th-two');
  assert.equal(t2.finalText, 'second answer');
  assert.deepEqual(t2.warnings, ['rate limit warning']);
  assert.equal(t2.error, null);
  assert.deepEqual(t2.usage, {
    inputTokens: 6,
    cachedInputTokens: 4,
    cacheWriteInputTokens: 0,
    outputTokens: 6,
    reasoningOutputTokens: 2,
  });
  assert.equal(t2.recordPath, recordFilePath(stateDir, job.jobId, 't2'));

  assert.equal(harness.calls.length, 2);
  const alphaCall = harness.calls.find((call) => call.args[1] === workA);
  const betaCall = harness.calls.find((call) => call.args[1] === workB);
  assert.ok(alphaCall, 'expected spawn for alpha');
  assert.ok(betaCall, 'expected spawn for beta');
  assert.equal(alphaCall.bin, 'codex');
  assert.deepEqual(alphaCall.args, [
    '-C', workA,
    '-s', 'workspace-write',
    '-m', 'task-model',
    '-c', 'model_reasoning_effort="high"',
    'exec', '--json', '--skip-git-repo-check',
    '--output-schema', '/tmp/schema-a.json',
    '-',
  ]);
  assert.equal(alphaCall.child.getInput(), 'do alpha');
  assert.deepEqual(betaCall.args, [
    '-C', workB,
    '-s', 'read-only',
    '-m', 'base-model',
    '-c', 'model_reasoning_effort="low"',
    'exec', '--json', '--skip-git-repo-check',
    '-',
  ]);
  assert.equal(betaCall.child.getInput(), 'do beta');

  const diskJob = readJson(jobFilePath(stateDir, job.jobId));
  assert.deepEqual(diskJob, job);

  const recordLines = fs.readFileSync(recordFilePath(stateDir, job.jobId, 't1'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(recordLines.length, 6);
  assert.equal(recordLines[0].type, 'meta');
  assert.deepEqual(recordLines.slice(1, -1).map((line) => line.type), ['event', 'event', 'event', 'event']);
  assert.equal(recordLines.at(-1).type, 'result');

  const summary = await dispatcher.read({ jobId: job.jobId });
  assert.deepEqual(summary, {
    jobId: job.jobId,
    taskId: 't1',
    view: 'summary',
    total: 4,
    result: {
      taskId: 't1',
      name: 'alpha',
      status: 'completed',
      threadId: 'th-one',
      exitCode: 0,
      signal: null,
      startedAt: t1.startedAt,
      finishedAt: t1.finishedAt,
      durationMs: t1.durationMs,
      finalText: 'first answer',
      usage: {
        inputTokens: 5,
        cachedInputTokens: 4,
        cacheWriteInputTokens: 1,
        outputTokens: 6,
        reasoningOutputTokens: 2,
      },
      warnings: [],
      error: null,
    },
    meta: {
      jobId: job.jobId,
      taskId: 't1',
      jobKind: 'dispatch',
      name: 'alpha',
      cwd: workA,
      model: 'task-model',
      reasoningEffort: 'high',
      sandbox: 'workspace-write',
      promptChars: 'do alpha'.length,
      promptPreview: 'do alpha',
      startedAt: t1.startedAt,
      threadId: 'th-one',
    },
  });

  const full = await dispatcher.read({ jobId: job.jobId, taskId: 't2', view: 'full' });
  assert.equal(full.view, 'full');
  assert.equal(full.total, 5);
  assert.equal(full.events.length, 5);
  assert.deepEqual(full.events[0], { type: 'thread.started', thread_id: 'th-two' });
  assert.deepEqual(full.events[2], {
    type: 'item.completed',
    item: { id: 'w-1', type: 'error', message: 'rate limit warning' },
  });
  assert.equal(full.result.finalText, 'second answer');
  assert.deepEqual(full.result.warnings, ['rate limit warning']);
  assert.deepEqual(full.result.usage, {
    inputTokens: 6,
    cachedInputTokens: 4,
    cacheWriteInputTokens: 0,
    outputTokens: 6,
    reasoningOutputTokens: 2,
  });

  const sliced = await dispatcher.read({
    jobId: job.jobId,
    taskId: 't2',
    view: 'full',
    start: 1,
    end: 3,
  });
  assert.equal(sliced.total, 5);
  assert.equal(sliced.events.length, 2);
  assert.deepEqual(sliced.events[0], { type: 'turn.started' });
  assert.deepEqual(sliced.events[1], full.events[2]);

  const listed = await dispatcher.list();
  assert.equal(listed.jobs.length, 1);
  assert.equal(listed.jobs[0].jobId, job.jobId);
  assert.equal(listed.jobs[0].kind, 'dispatch');
  assert.equal(listed.jobs[0].state, 'completed');
  assert.equal(listed.jobs[0].taskCount, 2);
  assert.deepEqual(listed.jobs[0].taskStatusCounts, { completed: 2 });
  assert.deepEqual(listed.jobs[0].tasks, [
    { taskId: 't1', name: 'alpha', status: 'completed', threadId: 'th-one', error: null },
    { taskId: 't2', name: 'beta', status: 'completed', threadId: 'th-two', error: null },
  ]);
  assert.deepEqual(logger.warnings, []);
});

test('dispatch and message apply config defaults and allowDangerousSandbox gates dangerous sandbox', async (t) => {
  const { stateDir, workA } = createSetup(t);
  const makeHarness = () => createSpawnHarness((call) => {
    setImmediate(() => {
      finishChild(call.child, { stdout: successStdout({ threadId: 'th-cfg', text: 'ok' }) });
    });
  });
  const config = {
    stateDir,
    defaultCwd: workA,
    defaultModel: 'cfg-model',
    defaultReasoningEffort: 'medium',
    defaultSandbox: 'workspace-write',
    defaultTimeoutMs: 12345,
    maxConcurrency: 1,
    allowDangerousSandbox: false,
  };

  const harness = makeHarness();
  const dispatcher = createDispatcher({
    config,
    deps: { spawnImpl: harness.spawnImpl, logger: createLogger() },
  });

  const job = await dispatcher.dispatch({ tasks: [{ prompt: 'use defaults' }] });
  assert.equal(job.cwd, workA);
  assert.deepEqual(job.options, {
    concurrency: 1,
    timeoutMs: 12345,
    sandbox: 'workspace-write',
    model: 'cfg-model',
    reasoningEffort: 'medium',
  });
  const task = job.tasks[0];
  assert.equal(task.taskId, 't1');
  assert.equal(task.name, 'task-1');
  assert.equal(task.cwd, workA);
  assert.equal(task.model, 'cfg-model');
  assert.equal(task.reasoningEffort, 'medium');
  assert.equal(task.sandbox, 'workspace-write');
  assert.equal(task.promptChars, 'use defaults'.length);
  assert.equal(task.promptPreview, 'use defaults');
  assert.equal(task.status, 'completed');
  assert.equal(task.threadId, 'th-cfg');
  assert.deepEqual(harness.calls[0].args, [
    '-C', workA,
    '-s', 'workspace-write',
    '-m', 'cfg-model',
    '-c', 'model_reasoning_effort="medium"',
    'exec', '--json', '--skip-git-repo-check',
    '-',
  ]);
  assert.equal(harness.calls[0].child.getInput(), 'use defaults');

  await assertRejectsCode(
    dispatcher.dispatch({
      tasks: [{ prompt: 'danger' }],
      sandbox: 'dangerously-bypass-approvals-and-sandbox',
    }),
    ErrorCodes.INPUT,
  );
  await assertRejectsCode(
    dispatcher.dispatch({
      tasks: [{ prompt: 'danger', sandbox: 'dangerously-bypass-approvals-and-sandbox' }],
    }),
    ErrorCodes.INPUT,
  );
  await assertRejectsCode(
    dispatcher.message({
      threadId: 'th-x',
      prompt: 'danger',
      cwd: workA,
      sandbox: 'dangerously-bypass-approvals-and-sandbox',
    }),
    ErrorCodes.INPUT,
  );
  assert.equal(harness.calls.length, 1);

  const harness2 = makeHarness();
  const dispatcher2 = createDispatcher({
    config: { ...config, allowDangerousSandbox: true },
    deps: { spawnImpl: harness2.spawnImpl, logger: createLogger() },
  });
  const dangerous = await dispatcher2.dispatch({
    tasks: [{ prompt: 'danger allowed' }],
    sandbox: 'dangerously-bypass-approvals-and-sandbox',
  });
  assert.equal(dangerous.state, 'completed');
  assert.equal(dangerous.tasks[0].sandbox, 'dangerously-bypass-approvals-and-sandbox');
  assert.deepEqual(dangerous.options.sandbox, 'dangerously-bypass-approvals-and-sandbox');
  assert.ok(harness2.calls[0].args.includes('dangerously-bypass-approvals-and-sandbox'));
});

test('dispatch/message/status/read/list/cancel validate inputs and create no state on rejection', async (t) => {
  const { stateDir, workA } = createSetup(t);
  const filePath = path.join(workA, 'not-a-dir.txt');
  fs.writeFileSync(filePath, 'x');
  let spawnCalls = 0;
  const dispatcher = createDispatcher({
    config: { stateDir, maxTasksPerDispatch: 2, maxConcurrency: 2 },
    deps: {
      spawnImpl: () => {
        spawnCalls += 1;
        throw new Error('must not spawn');
      },
      logger: createLogger(),
    },
  });
  const baseTask = { prompt: 'valid' };
  const input = ErrorCodes.INPUT;

  await assertRejectsCode(dispatcher.dispatch(), input);
  await assertRejectsCode(dispatcher.dispatch({}), input);
  await assertRejectsCode(dispatcher.dispatch('nope'), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [] }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: 'nope' }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [baseTask, baseTask, baseTask] }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [null] }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: ['x'] }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [{ prompt: '' }] }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [{ prompt: '   ' }] }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [{ prompt: 5 }] }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [{ prompt: 'a'.repeat(200001) }] }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [{ prompt: 'x', name: 5 }] }), input);

  await assertRejectsCode(dispatcher.dispatch({ tasks: [baseTask], concurrency: 0 }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [baseTask], concurrency: 17 }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [baseTask], concurrency: 1.5 }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [baseTask], concurrency: '2' }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [baseTask], timeoutMs: 0 }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [baseTask], timeoutMs: -1 }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [baseTask], timeoutMs: Infinity }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [baseTask], timeoutMs: '5' }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [baseTask], wait: 'yes' }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [baseTask], sandbox: 'bogus' }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [baseTask], sandbox: 5 }), input);
  await assertRejectsCode(dispatching(dispatcher, { tasks: [baseTask], model: 5 }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [baseTask], reasoningEffort: 5 }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [baseTask], cwd: path.join(workA, 'missing') }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [baseTask], cwd: filePath }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [{ prompt: 'x', sandbox: 'bogus' }] }), input);
  await assertRejectsCode(
    dispatcher.dispatch({ tasks: [{ prompt: 'x', sandbox: 'dangerously-bypass-approvals-and-sandbox' }] }),
    input,
  );
  await assertRejectsCode(dispatcher.dispatch({ tasks: [{ prompt: 'x', cwd: path.join(workA, 'missing') }] }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [{ prompt: 'x', cwd: filePath }] }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [{ prompt: 'x', timeoutMs: 0 }] }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [{ prompt: 'x', outputSchemaPath: '' }] }), input);
  await assertRejectsCode(dispatcher.dispatch({ tasks: [{ prompt: 'x', outputSchemaPath: 7 }] }), input);

  await assertRejectsCode(dispatcher.message(), input);
  await assertRejectsCode(dispatcher.message('nope'), input);
  await assertRejectsCode(dispatcher.message({ prompt: 'x' }), input);
  await assertRejectsCode(dispatcher.message({ threadId: '   ', prompt: 'x' }), input);
  await assertRejectsCode(dispatcher.message({ threadId: 5, prompt: 'x' }), input);
  await assertRejectsCode(dispatcher.message({ threadId: 'th-1' }), input);
  await assertRejectsCode(dispatcher.message({ threadId: 'th-1', prompt: '' }), input);
  await assertRejectsCode(dispatcher.message({ threadId: 'th-1', prompt: 'a'.repeat(200001) }), input);
  await assertRejectsCode(dispatcher.message({ threadId: 'th-1', prompt: 'x', timeoutMs: 0 }), input);
  await assertRejectsCode(dispatcher.message({ threadId: 'th-1', prompt: 'x', wait: 1 }), input);
  await assertRejectsCode(dispatcher.message({ threadId: 'th-1', prompt: 'x', sandbox: 'bogus' }), input);
  await assertRejectsCode(
    dispatcher.message({ threadId: 'th-1', prompt: 'x', cwd: path.join(workA, 'missing') }),
    input,
  );
  await assertRejectsCode(dispatcher.message({ threadId: 'th-1', prompt: 'x', wait: false, cwd: filePath }), input);

  for (const bad of [undefined, '', 'nope', 'job-', 42]) {
    await assertRejectsCode(dispatcher.status({ jobId: bad }), input);
    await assertRejectsCode(dispatcher.cancel({ jobId: bad }), input);
  }
  await assertRejectsCode(dispatcher.status({ jobId: 'job-zzzz' }), ErrorCodes.NOT_FOUND);
  await assertRejectsCode(dispatcher.cancel({ jobId: 'job-zzzz' }), ErrorCodes.NOT_FOUND);

  await assertRejectsCode(dispatcher.read(), input);
  await assertRejectsCode(dispatcher.read({ jobId: '' }), input);
  await assertRejectsCode(dispatcher.read({ jobId: 5 }), input);
  await assertRejectsCode(dispatcher.read({ jobId: 'job-zzzz', taskId: '' }), input);
  await assertRejectsCode(dispatcher.read({ jobId: 'job-zzzz', view: 'bogus' }), input);
  await assertRejectsCode(dispatcher.read({ jobId: 'job-zzzz', taskId: 't1', start: -1 }), input);
  await assertRejectsCode(dispatcher.read({ jobId: 'job-zzzz', taskId: 't1', end: 1.5 }), input);
  await assertRejectsCode(dispatcher.read({ jobId: 'job-zzzz' }), ErrorCodes.NOT_FOUND);

  await assertRejectsCode(dispatcher.list({ limit: 0 }), input);
  await assertRejectsCode(dispatcher.list({ limit: 101 }), input);
  await assertRejectsCode(dispatcher.list({ limit: 1.5 }), input);
  await assertRejectsCode(dispatcher.list({ limit: '5' }), input);
  await assertRejectsCode(dispatcher.list('nope'), input);

  assert.equal(spawnCalls, 0);
  assert.equal(fs.existsSync(stateDir), false);
});

function dispatching(dispatcher, options) {
  return dispatcher.dispatch(options);
}

test('dispatch classifies failed tasks (turn.failed, stderr, incomplete turn) and reports partial', async (t) => {
  const { stateDir, workA } = createSetup(t);
  const dirs = {
    ok: path.join(workA, 'ok'),
    fail: path.join(workA, 'fail'),
    stderr: path.join(workA, 'stderr'),
    incomplete: path.join(workA, 'incomplete'),
  };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir);

  const harness = createSpawnHarness((call) => {
    const dir = call.args[1];
    setImmediate(() => {
      if (dir === dirs.ok) {
        finishChild(call.child, { stdout: successStdout({ threadId: 'th-ok', text: 'all good' }), exitCode: 0 });
      } else if (dir === dirs.fail) {
        finishChild(call.child, {
          stdout: jsonl(
            { type: 'thread.started', thread_id: 'th-fail' },
            { type: 'turn.started' },
            { type: 'turn.failed', error: { message: 'model not found' } },
          ),
          exitCode: 1,
        });
      } else if (dir === dirs.stderr) {
        finishChild(call.child, {
          stdout: '',
          stderr: 'fatal: no rollout found for thread th-missing',
          exitCode: 2,
        });
      } else {
        finishChild(call.child, {
          stdout: jsonl(
            { type: 'thread.started', thread_id: 'th-incomplete' },
            { type: 'turn.started' },
          ),
          exitCode: 0,
        });
      }
    });
  });

  const dispatcher = createDispatcher({
    config: { stateDir },
    deps: { spawnImpl: harness.spawnImpl, logger: createLogger() },
  });
  const job = await dispatcher.dispatch({
    cwd: workA,
    concurrency: 4,
    tasks: [
      { name: 'ok', prompt: 'task ok', cwd: dirs.ok },
      { name: 'fail', prompt: 'task fail', cwd: dirs.fail },
      { name: 'stderr', prompt: 'task stderr', cwd: dirs.stderr },
      { name: 'incomplete', prompt: 'task incomplete', cwd: dirs.incomplete },
    ],
  });

  assert.equal(job.state, 'partial');
  assert.deepEqual(job.tasks.map((task) => task.taskId), ['t1', 't2', 't3', 't4']);
  assert.deepEqual(job.tasks.map((task) => task.status), ['completed', 'failed', 'failed', 'failed']);

  const okTask = job.tasks[0];
  assert.equal(okTask.threadId, 'th-ok');
  assert.equal(okTask.finalText, 'all good');
  assert.equal(okTask.error, null);
  assert.equal(okTask.exitCode, 0);

  const failedTask = job.tasks[1];
  assert.equal(failedTask.threadId, 'th-fail');
  assert.equal(failedTask.exitCode, 1);
  assert.equal(failedTask.signal, null);
  assert.equal(failedTask.finalText, '');
  assert.equal(failedTask.error, 'model not found');
  const failedRecord = await dispatcher.read({ jobId: job.jobId, taskId: 't2', view: 'full' });
  assert.equal(failedRecord.total, 3);
  assert.deepEqual(failedRecord.events[2], {
    type: 'turn.failed',
    error: { message: 'model not found' },
  });
  assert.equal(failedRecord.result.status, 'failed');
  assert.equal(failedRecord.result.error, 'model not found');
  assert.equal(failedRecord.result.threadId, 'th-fail');

  const stderrTask = job.tasks[2];
  assert.equal(stderrTask.threadId, null);
  assert.equal(stderrTask.exitCode, 2);
  assert.equal(stderrTask.error, 'fatal: no rollout found for thread th-missing');
  const stderrRecord = await dispatcher.read({ jobId: job.jobId, taskId: 't3', view: 'full' });
  assert.equal(stderrRecord.total, 0);
  assert.deepEqual(stderrRecord.events, []);
  assert.equal(stderrRecord.result.error, 'fatal: no rollout found for thread th-missing');

  const incompleteTask = job.tasks[3];
  assert.equal(incompleteTask.threadId, 'th-incomplete');
  assert.equal(incompleteTask.exitCode, 0);
  assert.equal(incompleteTask.error, 'Codex did not complete a turn');

  assert.equal(harness.calls.length, 4);
  const okCall = harness.calls.find((call) => call.args[1] === dirs.ok);
  assert.equal(okCall.child.getInput(), 'task ok');
  assert.equal(readJson(jobFilePath(stateDir, job.jobId)).state, 'partial');
});

test('all-failed dispatch classifies missing turn, signal, exit code and spawn errors as failed', async (t) => {
  const { stateDir, workA } = createSetup(t);
  const dirs = {
    incomplete: path.join(workA, 'incomplete'),
    signal: path.join(workA, 'signal'),
    exit: path.join(workA, 'exit'),
    spawnfail: path.join(workA, 'spawnfail'),
  };
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir);

  const harness = createSpawnHarness((call) => {
    const dir = call.args[1];
    if (dir === dirs.spawnfail) throw new Error('spawn exploded');
    setImmediate(() => {
      if (dir === dirs.incomplete) {
        finishChild(call.child, {
          stdout: jsonl(
            { type: 'thread.started', thread_id: 'th-inc' },
            { type: 'turn.started' },
          ),
          exitCode: 0,
        });
      } else if (dir === dirs.signal) {
        finishChild(call.child, { stdout: '', stderr: '', exitCode: null, signal: 'SIGKILL' });
      } else {
        finishChild(call.child, { stdout: '', stderr: '', exitCode: 3 });
      }
    });
  });

  const dispatcher = createDispatcher({
    config: { stateDir },
    deps: { spawnImpl: harness.spawnImpl, logger: createLogger() },
  });
  const job = await dispatcher.dispatch({
    cwd: workA,
    concurrency: 4,
    tasks: [
      { prompt: 'incomplete', cwd: dirs.incomplete },
      { prompt: 'signal', cwd: dirs.signal },
      { prompt: 'exit', cwd: dirs.exit },
      { prompt: 'spawnfail', cwd: dirs.spawnfail },
    ],
  });

  assert.equal(job.state, 'failed');
  assert.deepEqual(job.tasks.map((task) => task.status), ['failed', 'failed', 'failed', 'failed']);

  const [incomplete, killed, exited, spawnFailed] = job.tasks;
  assert.equal(incomplete.threadId, 'th-inc');
  assert.equal(incomplete.error, 'Codex did not complete a turn');
  assert.equal(incomplete.exitCode, 0);

  assert.equal(killed.signal, 'SIGKILL');
  assert.equal(killed.exitCode, null);
  assert.equal(killed.error, 'Codex terminated by signal SIGKILL');

  assert.equal(exited.exitCode, 3);
  assert.equal(exited.error, 'Codex exited with code 3');

  assert.equal(spawnFailed.exitCode, null);
  assert.equal(spawnFailed.signal, null);
  assert.equal(spawnFailed.threadId, null);
  assert.equal(spawnFailed.error, 'spawn exploded');
  assert.equal(readJson(jobFilePath(stateDir, job.jobId)).state, 'failed');
});

test('task timeout kills the child via SIGTERM and classifies the task as timeout', async (t) => {
  const { stateDir, workA } = createSetup(t);
  const harness = createSpawnHarness((call) => {
    call.child.onKill = (signal) => {
      if (signal === 'SIGTERM') {
        finishChild(call.child, { exitCode: null, signal: 'SIGTERM' });
      }
    };
  });
  const dispatcher = createDispatcher({
    config: { stateDir },
    deps: { spawnImpl: harness.spawnImpl, logger: createLogger() },
  });

  const wallStart = Date.now();
  const job = await dispatcher.dispatch({
    cwd: workA,
    tasks: [{ prompt: 'slow task', timeoutMs: 40 }],
  });
  const wallElapsed = Date.now() - wallStart;

  assert.ok(wallElapsed >= 20, `dispatch should wait for timeout, got ${wallElapsed}ms`);
  assert.equal(job.state, 'failed');
  const task = job.tasks[0];
  assert.equal(task.status, 'timeout');
  assert.equal(task.error, 'Codex timed out after 40ms');
  assert.equal(task.exitCode, null);
  assert.equal(task.signal, 'SIGTERM');
  assert.ok(task.startedAt);
  assert.ok(task.finishedAt);
  assert.equal(typeof task.durationMs, 'number');
  assert.ok(task.durationMs >= 20, `expected durationMs >= 20, got ${task.durationMs}`);
  assert.equal(harness.calls.length, 1);
  assert.deepEqual(harness.calls[0].child.killCalls, ['SIGTERM']);
  assert.equal(harness.calls[0].child.getInput(), 'slow task');

  const record = await dispatcher.read({ jobId: job.jobId });
  assert.equal(record.result.status, 'timeout');
  assert.equal(record.result.error, 'Codex timed out after 40ms');
  assert.equal(record.result.signal, 'SIGTERM');
  assert.equal(record.total, 0);
});

test('injected runCodex normalized results, throws and raw timeout shapes are handled', async (t) => {
  const { stateDir, workA, workB } = createSetup(t);
  const calls = [];
  const runCodex = async (request) => {
    calls.push(request);
    if (request.args[1] === workA) {
      return {
        status: 'completed',
        exitCode: 0,
        signal: null,
        threadId: 'th-normalized',
        finalText: 'normalized answer',
        usage: {
          inputTokens: 1,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 2,
          reasoningOutputTokens: 0,
        },
        warnings: ['normalized warning'],
        error: null,
        events: [{ type: 'custom.event', value: 1 }],
      };
    }
    throw new Error('synthetic failure');
  };
  const dispatcher = createDispatcher({
    config: { stateDir },
    deps: {
      runCodex,
      logger: createLogger(),
      spawnImpl: () => {
        throw new Error('spawn must not be used when runCodex is injected');
      },
    },
  });
  const job = await dispatcher.dispatch({
    cwd: workA,
    concurrency: 2,
    tasks: [
      { name: 'norm', prompt: 'normalized', cwd: workA },
      { name: 'boom', prompt: 'throws', cwd: workB },
    ],
  });

  assert.equal(job.state, 'partial');
  const normalized = job.tasks[0];
  assert.equal(normalized.status, 'completed');
  assert.equal(normalized.finalText, 'normalized answer');
  assert.equal(normalized.threadId, 'th-normalized');
  assert.equal(normalized.exitCode, 0);
  assert.equal(normalized.signal, null);
  assert.equal(normalized.error, null);
  assert.deepEqual(normalized.warnings, ['normalized warning']);
  assert.deepEqual(normalized.usage, {
    inputTokens: 1,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 2,
    reasoningOutputTokens: 0,
  });

  const thrown = job.tasks[1];
  assert.equal(thrown.status, 'failed');
  assert.equal(thrown.error, 'synthetic failure');
  assert.equal(thrown.threadId, null);
  assert.ok(thrown.startedAt);
  assert.ok(thrown.finishedAt);

  assert.equal(calls.length, 2);
  const normCall = calls.find((call) => call.stdin === 'normalized');
  assert.equal(normCall.timeoutMs, 600000);
  assert.equal(normCall.codexBin, 'codex');
  assert.equal(typeof normCall.spawnImpl, 'function');
  assert.deepEqual(normCall.args, [
    '-C', workA,
    '-s', 'read-only',
    'exec', '--json', '--skip-git-repo-check',
    '-',
  ]);

  const rec = await dispatcher.read({ jobId: job.jobId, taskId: 't1', view: 'full' });
  assert.equal(rec.total, 1);
  assert.deepEqual(rec.events, [{ type: 'custom.event', value: 1 }]);
  assert.equal(rec.result.status, 'completed');
  assert.equal(rec.result.finalText, 'normalized answer');

  const rawTimeoutDispatcher = createDispatcher({
    config: { stateDir },
    deps: {
      logger: createLogger(),
      spawnImpl: () => {
        throw new Error('spawn must not be used');
      },
      runCodex: async () => ({
        exitCode: null,
        signal: 'SIGTERM',
        stdout: '',
        stderr: '',
        timedOut: true,
        spawnError: null,
      }),
    },
  });
  const timed = await rawTimeoutDispatcher.dispatch({
    tasks: [{ prompt: 'raw timeout', cwd: workA, timeoutMs: 777 }],
  });
  assert.equal(timed.state, 'failed');
  assert.equal(timed.tasks[0].status, 'timeout');
  assert.equal(timed.tasks[0].error, 'Codex timed out after 777ms');
  assert.equal(timed.tasks[0].signal, 'SIGTERM');
});

test('message resumes a thread with kind message, exec resume args and preserved threadId', async (t) => {
  const { stateDir, workA, workB } = createSetup(t);
  const harness = createSpawnHarness((call) => {
    setImmediate(() => {
      finishChild(call.child, {
        stdout: successStdout({ threadId: 'th-123', text: 'resumed answer' }),
        exitCode: 0,
      });
    });
  });
  const dispatcher = createDispatcher({
    config: { stateDir, defaultCwd: workA },
    deps: { spawnImpl: harness.spawnImpl, logger: createLogger() },
  });

  const job = await dispatcher.message({
    threadId: '  th-123  ',
    prompt: 'continue the work',
    cwd: workB,
    sandbox: 'workspace-write',
    model: 'gpt-6',
    reasoningEffort: 'high',
    timeoutMs: 5000,
  });

  assert.match(job.jobId, /^job-[a-z0-9-]{4,64}$/);
  assert.equal(job.kind, 'message');
  assert.equal(job.state, 'completed');
  assert.equal(job.cwd, workB);
  assert.deepEqual(job.options, {
    concurrency: 1,
    timeoutMs: 5000,
    sandbox: 'workspace-write',
    model: 'gpt-6',
    reasoningEffort: 'high',
  });
  assert.equal(job.tasks.length, 1);
  const task = job.tasks[0];
  assert.equal(task.taskId, 't1');
  assert.equal(task.name, 'message');
  assert.equal(task.threadId, 'th-123');
  assert.equal(task.status, 'completed');
  assert.equal(task.finalText, 'resumed answer');
  assert.equal(task.promptChars, 'continue the work'.length);
  assert.equal(task.promptPreview, 'continue the work');
  assert.equal(task.recordPath, recordFilePath(stateDir, job.jobId, 't1'));

  assert.equal(harness.calls.length, 1);
  assert.equal(harness.calls[0].bin, 'codex');
  assert.deepEqual(harness.calls[0].args, [
    '-C', workB,
    '-s', 'workspace-write',
    '-m', 'gpt-6',
    '-c', 'model_reasoning_effort="high"',
    'exec', 'resume', 'th-123', '--json', '--skip-git-repo-check',
    '-',
  ]);
  assert.equal(harness.calls[0].child.getInput(), 'continue the work');

  const summary = await dispatcher.read({ jobId: job.jobId });
  assert.equal(summary.meta.jobKind, 'message');
  assert.equal(summary.meta.name, 'message');
  assert.equal(summary.meta.threadId, 'th-123');
  assert.equal(summary.result.threadId, 'th-123');
  assert.equal(summary.result.status, 'completed');
  assert.equal(readJson(jobFilePath(stateDir, job.jobId)).kind, 'message');
});

test('message keeps the supplied threadId when resume fails before producing output', async (t) => {
  const { stateDir, workA } = createSetup(t);
  const harness = createSpawnHarness((call) => {
    setImmediate(() => {
      finishChild(call.child, {
        stdout: '',
        stderr: 'no rollout found for thread th-missing',
        exitCode: 1,
      });
    });
  });
  const dispatcher = createDispatcher({
    config: { stateDir },
    deps: { spawnImpl: harness.spawnImpl, logger: createLogger() },
  });

  const job = await dispatcher.message({
    threadId: 'th-missing',
    prompt: 'hello?',
    cwd: workA,
    timeoutMs: 2000,
  });

  assert.equal(job.kind, 'message');
  assert.equal(job.state, 'failed');
  const task = job.tasks[0];
  assert.equal(task.status, 'failed');
  assert.equal(task.threadId, 'th-missing');
  assert.equal(task.error, 'no rollout found for thread th-missing');
  assert.equal(task.exitCode, 1);
  assert.deepEqual(harness.calls[0].args, [
    '-C', workA,
    '-s', 'read-only',
    'exec', 'resume', 'th-missing', '--json', '--skip-git-repo-check',
    '-',
  ]);

  const summary = await dispatcher.read({ jobId: job.jobId });
  assert.equal(summary.meta.threadId, 'th-missing');
  assert.equal(summary.result.threadId, 'th-missing');
  assert.equal(summary.result.error, 'no rollout found for thread th-missing');
});

test('dispatch with wait=false returns immediately and completes in the background', async (t) => {
  const { stateDir, workA } = createSetup(t);
  const pending = new Map();
  const calls = [];
  const runCodex = async (request) => {
    calls.push(request);
    const gate = deferred();
    pending.set(request.stdin, gate);
    const { stdout } = await gate.promise;
    return {
      exitCode: 0,
      signal: null,
      stdout,
      stderr: '',
      timedOut: false,
      spawnError: null,
    };
  };
  const dispatcher = createDispatcher({
    config: { stateDir, maxConcurrency: 2 },
    deps: {
      runCodex,
      logger: createLogger(),
      spawnImpl: () => {
        throw new Error('spawn must not be used');
      },
    },
  });

  const job = await dispatcher.dispatch({
    cwd: workA,
    tasks: [{ prompt: 'one' }, { prompt: 'two' }],
    wait: false,
  });

  assert.equal(job.state, 'running');
  assert.equal(job.tasks[0].status, 'running');
  assert.ok(job.tasks[0].startedAt);
  assert.equal(job.tasks[0].finishedAt, null);
  assert.equal(job.tasks[1].status, 'running');

  await waitFor(() => pending.has('one') && pending.has('two'), 'both tasks to be pending');
  const inMemoryRunning = await dispatcher.status({ jobId: job.jobId });
  assert.equal(inMemoryRunning.state, 'running');
  assert.equal(inMemoryRunning.tasks[0].status, 'running');

  pending.get('one').resolve({
    stdout: successStdout({ threadId: 'th-one', text: 'answer one' }),
  });
  await waitFor(
    async () => (await dispatcher.status({ jobId: job.jobId })).tasks[0].status === 'completed',
    'task one to complete',
  );
  const mid = await dispatcher.status({ jobId: job.jobId });
  assert.equal(mid.state, 'running');
  assert.equal(mid.tasks[0].status, 'completed');
  assert.equal(mid.tasks[1].status, 'running');

  pending.get('two').resolve({
    stdout: successStdout({ threadId: 'th-two', text: 'answer two' }),
  });
  await waitFor(
    async () => (await dispatcher.status({ jobId: job.jobId })).state === 'completed',
    'job to complete',
  );
  const final = await dispatcher.status({ jobId: job.jobId });
  assert.equal(final.state, 'completed');
  assert.equal(final.tasks[0].status, 'completed');
  assert.equal(final.tasks[1].status, 'completed');
  assert.equal(final.tasks[0].finalText, 'answer one');
  assert.equal(final.tasks[1].finalText, 'answer two');

  const file = jobFilePath(stateDir, job.jobId);
  await waitFor(async () => {
    const current = await dispatcher.status({ jobId: job.jobId });
    if (current.state !== 'completed') return false;
    try {
      return JSON.stringify(readJson(file)) === JSON.stringify(current);
    } catch {
      return false;
    }
  }, 'persisted job to match final status');
  assert.deepEqual(readJson(file), await dispatcher.status({ jobId: job.jobId }));

  const listed = await dispatcher.list();
  assert.equal(listed.jobs.length, 1);
  assert.equal(listed.jobs[0].jobId, job.jobId);
  assert.equal(listed.jobs[0].state, 'completed');
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((call) => call.stdin).sort(), ['one', 'two']);
});

test('dispatch enforces the concurrency pool limit, preserves task order and supports out-of-order completion', async (t) => {
  const { stateDir, workA } = createSetup(t);
  const gates = new Map();
  const started = [];
  let active = 0;
  let maxActive = 0;
  const prompts = ['one', 'two', 'three', 'four', 'five'];
  const runCodex = async (request) => {
    const prompt = request.stdin;
    started.push(prompt);
    active += 1;
    maxActive = Math.max(maxActive, active);
    const gate = deferred();
    gates.set(prompt, gate);
    const { stdout } = await gate.promise;
    active -= 1;
    return {
      exitCode: 0,
      signal: null,
      stdout,
      stderr: '',
      timedOut: false,
      spawnError: null,
    };
  };
  const dispatcher = createDispatcher({
    config: { stateDir, maxConcurrency: 4 },
    deps: {
      runCodex,
      logger: createLogger(),
      spawnImpl: () => {
        throw new Error('spawn must not be used');
      },
    },
  });

  const job = await dispatcher.dispatch({
    cwd: workA,
    concurrency: 2,
    wait: false,
    tasks: prompts.map((prompt) => ({ prompt, name: `n-${prompt}` })),
  });

  await waitFor(() => started.length === 2, 'first two tasks to start');
  assert.deepEqual(started, ['one', 'two']);
  assert.equal(active, 2);
  assert.equal(maxActive, 2);
  const initial = await dispatcher.status({ jobId: job.jobId });
  assert.deepEqual(initial.tasks.map((task) => task.status), [
    'running', 'running', 'queued', 'queued', 'queued',
  ]);
  assert.deepEqual(initial.tasks.map((task) => task.taskId), ['t1', 't2', 't3', 't4', 't5']);

  // Finish task two first; task three should take the freed slot.
  gates.get('two').resolve({ stdout: successStdout({ threadId: 'th-two', text: 'done two' }) });
  await waitFor(() => started.includes('three'), 'task three to start');
  assert.deepEqual(started, ['one', 'two', 'three']);
  assert.equal(active, 2);
  assert.equal(maxActive, 2);

  gates.get('one').resolve({ stdout: successStdout({ threadId: 'th-one', text: 'done one' }) });
  await waitFor(() => started.includes('four'), 'task four to start');
  assert.deepEqual(started, ['one', 'two', 'three', 'four']);
  assert.equal(active, 2);
  assert.equal(maxActive, 2);

  gates.get('three').resolve({ stdout: successStdout({ threadId: 'th-three', text: 'done three' }) });
  await waitFor(() => started.includes('five'), 'task five to start');
  assert.deepEqual(started, ['one', 'two', 'three', 'four', 'five']);
  assert.equal(active, 2);
  assert.equal(maxActive, 2);

  gates.get('four').resolve({ stdout: successStdout({ threadId: 'th-four', text: 'done four' }) });
  gates.get('five').resolve({ stdout: successStdout({ threadId: 'th-five', text: 'done five' }) });
  await waitFor(
    async () => (await dispatcher.status({ jobId: job.jobId })).state === 'completed',
    'job to complete',
  );
  const final = await dispatcher.status({ jobId: job.jobId });
  assert.equal(maxActive, 2);
  assert.equal(started.length, 5);
  assert.deepEqual(final.tasks.map((task) => task.taskId), ['t1', 't2', 't3', 't4', 't5']);
  assert.deepEqual(final.tasks.map((task) => task.name), ['n-one', 'n-two', 'n-three', 'n-four', 'n-five']);
  assert.deepEqual(final.tasks.map((task) => task.status), [
    'completed', 'completed', 'completed', 'completed', 'completed',
  ]);
  assert.deepEqual(final.tasks.map((task) => task.threadId), [
    'th-one', 'th-two', 'th-three', 'th-four', 'th-five',
  ]);
  assert.deepEqual(final.tasks.map((task) => task.finalText), [
    'done one', 'done two', 'done three', 'done four', 'done five',
  ]);
});

test('cancel kills the running task with SIGTERM, cancels queued tasks without starting them and persists records', async (t) => {
  const { stateDir, workA } = createSetup(t);
  let killedResolve;
  const killed = new Promise((resolve) => {
    killedResolve = resolve;
  });
  const harness = createSpawnHarness((call) => {
    call.child.onKill = (signal) => {
      if (signal === 'SIGTERM') {
        finishChild(call.child, { exitCode: null, signal: 'SIGTERM' });
      }
    };
    call.child.once('close', () => killedResolve());
  });
  const dispatcher = createDispatcher({
    config: { stateDir, maxConcurrency: 2 },
    deps: { spawnImpl: harness.spawnImpl, logger: createLogger() },
  });

  const job = await dispatcher.dispatch({
    cwd: workA,
    concurrency: 1,
    wait: false,
    tasks: [
      { name: 'slow', prompt: 'long running' },
      { name: 'next', prompt: 'queued second' },
      { name: 'last', prompt: 'queued third' },
    ],
  });
  assert.equal(job.tasks[0].status, 'running');
  await waitFor(() => harness.calls.length === 1, 'first task to spawn');

  const result = await dispatcher.cancel({ jobId: job.jobId });
  assert.deepEqual(result, {
    jobId: job.jobId,
    state: 'cancelled',
    cancelledTaskIds: ['t1', 't2', 't3'],
  });
  assert.deepEqual(harness.calls[0].child.killCalls, ['SIGTERM']);

  const cancelled = await dispatcher.status({ jobId: job.jobId });
  assert.equal(cancelled.state, 'cancelled');
  const running = cancelled.tasks[0];
  assert.equal(running.status, 'cancelled');
  assert.equal(running.error, 'cancelled');
  assert.equal(running.exitCode, null);
  assert.equal(running.signal, null);
  assert.equal(typeof running.durationMs, 'number');
  assert.ok(running.durationMs >= 0);
  assert.ok(running.startedAt);
  assert.ok(running.finishedAt);
  assert.equal(running.recordPath, recordFilePath(stateDir, job.jobId, 't1'));

  for (const task of cancelled.tasks.slice(1)) {
    assert.equal(task.status, 'cancelled');
    assert.equal(task.error, 'cancelled');
    assert.equal(task.startedAt, null);
    assert.ok(task.finishedAt);
    assert.equal(task.durationMs, null);
    assert.equal(task.exitCode, null);
    assert.equal(task.signal, null);
    assert.equal(task.recordPath, recordFilePath(stateDir, job.jobId, task.taskId));
  }

  await killed;
  await tick(25);
  assert.equal(harness.calls.length, 1);
  const afterSettling = await dispatcher.status({ jobId: job.jobId });
  assert.equal(afterSettling.state, 'cancelled');
  assert.equal(afterSettling.tasks[0].status, 'cancelled');
  assert.equal(afterSettling.tasks[0].error, 'cancelled');
  assert.equal(afterSettling.tasks[0].finalText, '');
  assert.equal(harness.calls.length, 1);

  const rec1 = await dispatcher.read({ jobId: job.jobId, taskId: 't1', view: 'full' });
  assert.equal(rec1.result.status, 'cancelled');
  assert.equal(rec1.result.error, 'cancelled');
  assert.equal(rec1.total, 0);
  assert.deepEqual(rec1.events, []);
  const rec2 = await dispatcher.read({ jobId: job.jobId, taskId: 't2' });
  assert.equal(rec2.result.status, 'cancelled');
  assert.equal(rec2.result.error, 'cancelled');

  assert.deepEqual(await dispatcher.cancel({ jobId: job.jobId }), {
    jobId: job.jobId,
    state: 'cancelled',
    cancelledTaskIds: [],
  });

  const file = jobFilePath(stateDir, job.jobId);
  await waitFor(() => {
    try {
      return readJson(file).state === 'cancelled';
    } catch {
      return false;
    }
  }, 'persisted job to be cancelled');
  const disk = readJson(file);
  assert.equal(disk.state, 'cancelled');
  assert.deepEqual(disk.tasks.map((task) => task.status), ['cancelled', 'cancelled', 'cancelled']);
  assert.equal(harness.calls.length, 1);
});

test('cancel on completed jobs and persisted jobs reports state without changing tasks', async (t) => {
  const { stateDir, workA } = createSetup(t);
  const harness = createSpawnHarness((call) => {
    setImmediate(() => {
      finishChild(call.child, { stdout: successStdout({ threadId: 'th-done', text: 'done' }) });
    });
  });
  const dispatcher = createDispatcher({
    config: { stateDir },
    deps: { spawnImpl: harness.spawnImpl, logger: createLogger() },
  });
  const job = await dispatcher.dispatch({ cwd: workA, tasks: [{ prompt: 'quick' }] });
  assert.equal(job.state, 'completed');

  assert.deepEqual(await dispatcher.cancel({ jobId: job.jobId }), {
    jobId: job.jobId,
    state: 'completed',
    cancelledTaskIds: [],
  });
  const after = await dispatcher.status({ jobId: job.jobId });
  assert.deepEqual(after, job);
  assert.equal(after.tasks[0].status, 'completed');

  const fresh = createDispatcher({
    config: { stateDir },
    deps: {
      spawnImpl: () => {
        throw new Error('must not spawn');
      },
      logger: createLogger(),
    },
  });
  assert.deepEqual(await fresh.cancel({ jobId: job.jobId }), {
    jobId: job.jobId,
    state: 'completed',
    cancelledTaskIds: [],
  });
});

test('job and record persistence survive a fresh dispatcher and never store the full prompt', async (t) => {
  const { stateDir, workA } = createSetup(t);
  const secretTail = 'SECRET_TAIL_MARKER_9f3c';
  const prompt = `summarize the repository ${'x'.repeat(260)} ${secretTail}`;
  const harness = createSpawnHarness((call) => {
    setImmediate(() => {
      finishChild(call.child, {
        stdout: successStdout({
          threadId: 'th-persist',
          text: 'summary complete',
          usage: { input_tokens: 2, cached_input_tokens: 0, output_tokens: 3, reasoning_output_tokens: 0 },
        }),
        exitCode: 0,
      });
    });
  });
  const dispatcher = createDispatcher({
    config: { stateDir, defaultCwd: workA },
    deps: { spawnImpl: harness.spawnImpl, logger: createLogger() },
  });

  const job = await dispatcher.dispatch({
    tasks: [{ name: 'persist-me', prompt, cwd: workA }],
  });
  assert.equal(job.state, 'completed');
  const task = job.tasks[0];
  assert.equal(task.promptChars, prompt.length);
  assert.equal(task.promptPreview.length, 200);
  assert.ok(task.promptPreview.startsWith('summarize the repository'));
  assert.equal(harness.calls[0].child.getInput(), prompt);

  const jobFile = jobFilePath(stateDir, job.jobId);
  const jobText = fs.readFileSync(jobFile, 'utf8');
  assert.ok(!jobText.includes(secretTail), 'job file must not contain full prompt tail');
  assert.ok(!jobText.includes(prompt), 'job file must not contain full prompt');

  const recordFile = recordFilePath(stateDir, job.jobId, 't1');
  const recordText = fs.readFileSync(recordFile, 'utf8');
  assert.ok(!recordText.includes(secretTail), 'record file must not contain full prompt tail');
  assert.ok(!recordText.includes(prompt), 'record file must not contain full prompt');
  const lines = recordText.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 6);
  assert.equal(lines[0].type, 'meta');
  assert.equal(lines[0].jobId, job.jobId);
  assert.equal(lines[0].promptPreview.length, 200);
  assert.deepEqual(new Set(lines.slice(1, -1).map((line) => line.type)), new Set(['event']));
  assert.equal(lines.at(-1).type, 'result');
  assert.equal(lines.at(-1).status, 'completed');

  const fresh = createDispatcher({
    config: { stateDir },
    deps: {
      spawnImpl: () => {
        throw new Error('must not spawn');
      },
      logger: createLogger(),
    },
  });
  assert.deepEqual(await fresh.status({ jobId: job.jobId }), job);

  const summary = await fresh.read({ jobId: job.jobId, taskId: 't1' });
  assert.equal(summary.result.finalText, 'summary complete');
  assert.deepEqual(summary.result.usage, {
    inputTokens: 2,
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: 3,
    reasoningOutputTokens: 0,
  });
  assert.equal(summary.meta.name, 'persist-me');
  assert.equal(summary.meta.promptPreview.length, 200);

  const listed = await fresh.list({ limit: 10 });
  assert.equal(listed.jobs.length, 1);
  assert.equal(listed.jobs[0].jobId, job.jobId);
  assert.equal(listed.jobs[0].kind, 'dispatch');
  assert.equal(listed.jobs[0].state, 'completed');
  assert.equal(listed.jobs[0].taskCount, 1);
  assert.equal(listed.jobs[0].taskStatusCounts.completed, 1);
  assert.deepEqual(listed.jobs[0].tasks, [
    { taskId: 't1', name: 'persist-me', status: 'completed', threadId: 'th-persist', error: null },
  ]);
});

test('injected store, records, pathExists, now, random, runCodex and logger are honored', async (t) => {
  const { root, workA } = createSetup(t);
  const stateDir = path.join(root, 'unused-state');
  const fixedNow = 1700000000000;
  const iso = new Date(fixedNow).toISOString();
  const expectedId = `job-${fixedNow.toString(36)}-8000`;
  const virtualCwd = '/virtual/codex-fleet-project';

  const saved = [];
  let lastLimit = null;
  const store = {
    saveJob(job) {
      saved.push(JSON.parse(JSON.stringify(job)));
    },
    async loadJob(jobId) {
      const found = [...saved].reverse().find((job) => job.jobId === jobId);
      if (!found) throw new CodexFleetError(ErrorCodes.NOT_FOUND, `job not found: ${jobId}`);
      return found;
    },
    async listJobs({ limit } = {}) {
      lastLimit = limit;
      return [{ jobId: 'job-custom-summary', state: 'completed', custom: true }];
    },
  };
  const recordWrites = [];
  const recordReads = [];
  const records = {
    writeTaskRecord(jobId, taskId, payload) {
      recordWrites.push({ jobId, taskId, payload: JSON.parse(JSON.stringify(payload)) });
      return `/custom/records/${jobId}-${taskId}.jsonl`;
    },
    recordPath(jobId, taskId) {
      return `/custom/records/${jobId}-${taskId}.jsonl`;
    },
    readTaskRecord(request) {
      recordReads.push({ ...request });
      return { custom: true, request: { ...request } };
    },
  };
  const pathChecks = [];
  const pathExists = (target) => {
    pathChecks.push(target);
    return target === virtualCwd;
  };
  const runCalls = [];
  const runCodex = async (request) => {
    runCalls.push(request);
    return {
      status: 'completed',
      exitCode: 0,
      signal: null,
      threadId: 'th-custom',
      finalText: 'custom done',
      usage: null,
      warnings: [],
      error: null,
      events: [{ type: 'evt.custom', n: 1 }],
    };
  };
  const logger = createLogger();
  const deps = {
    store,
    records,
    pathExists,
    now: () => fixedNow,
    random: () => 0.5,
    runCodex,
    logger,
  };
  const dispatcher = createDispatcher({ config: { stateDir }, deps });

  const job = await dispatcher.dispatch({
    cwd: virtualCwd,
    tasks: [{ prompt: 'injected' }],
  });
  assert.equal(job.jobId, expectedId);
  assert.equal(job.createdAt, iso);
  assert.equal(job.updatedAt, iso);
  assert.equal(job.state, 'completed');
  assert.equal(job.cwd, virtualCwd);
  const task = job.tasks[0];
  assert.equal(task.cwd, virtualCwd);
  assert.equal(task.startedAt, iso);
  assert.equal(task.finishedAt, iso);
  assert.equal(task.durationMs, 0);
  assert.equal(task.recordPath, `/custom/records/${expectedId}-t1.jsonl`);
  assert.equal(task.threadId, 'th-custom');
  assert.equal(task.finalText, 'custom done');

  assert.ok(pathChecks.includes(virtualCwd));
  assert.equal(runCalls.length, 1);
  assert.equal(runCalls[0].stdin, 'injected');
  assert.equal(runCalls[0].timeoutMs, 600000);
  assert.equal(runCalls[0].codexBin, 'codex');
  assert.deepEqual(runCalls[0].args, [
    '-C', virtualCwd,
    '-s', 'read-only',
    'exec', '--json', '--skip-git-repo-check',
    '-',
  ]);

  assert.ok(saved.length >= 3);
  assert.equal(saved[0].jobId, expectedId);
  assert.equal(saved[0].state, 'queued');
  assert.equal(saved[0].createdAt, iso);
  assert.equal(saved[0].updatedAt, iso);
  assert.equal(saved[0].tasks.length, 1);
  assert.equal(saved[0].tasks[0].status, 'queued');
  assert.ok(saved.some((snapshot) => snapshot.state === 'running'));
  assert.equal(saved.at(-1).state, 'completed');
  assert.equal(saved.at(-1).tasks[0].status, 'completed');

  assert.equal(recordWrites.length, 1);
  assert.equal(recordWrites[0].jobId, expectedId);
  assert.equal(recordWrites[0].taskId, 't1');
  assert.equal(recordWrites[0].payload.result.status, 'completed');
  assert.equal(recordWrites[0].payload.result.finalText, 'custom done');
  assert.deepEqual(recordWrites[0].payload.events, [{ type: 'evt.custom', n: 1 }]);
  assert.equal(recordWrites[0].payload.meta.jobId, expectedId);
  assert.equal(recordWrites[0].payload.meta.jobKind, 'dispatch');

  const readResult = await dispatcher.read({
    jobId: expectedId,
    taskId: 't5',
    view: 'full',
    start: 1,
    end: 3,
  });
  assert.deepEqual(readResult, {
    custom: true,
    request: {
      stateDir,
      jobId: expectedId,
      taskId: 't5',
      view: 'full',
      start: 1,
      end: 3,
    },
  });
  assert.equal(recordReads.length, 1);

  const listedDefault = await dispatcher.list();
  assert.equal(lastLimit, 20);
  assert.deepEqual(listedDefault, {
    jobs: [{ jobId: 'job-custom-summary', state: 'completed', custom: true }],
  });
  const listedSeven = await dispatcher.list({ limit: 7 });
  assert.equal(lastLimit, 7);
  assert.deepEqual(listedSeven, listedDefault);
  assert.deepEqual(logger.warnings, []);

  const fresh = createDispatcher({
    config: { stateDir },
    deps: {
      store,
      records,
      logger: createLogger(),
      runCodex: async () => {
        throw new Error('must not run');
      },
      spawnImpl: () => {
        throw new Error('must not spawn');
      },
    },
  });
  assert.deepEqual(await fresh.status({ jobId: expectedId }), job);
});

test('initial persistence failure rejects dispatch with STATE and does not start tasks', async (t) => {
  const { stateDir, workA } = createSetup(t);
  const recordWrites = [];
  let runCalls = 0;
  const store = {
    async saveJob() {
      throw new CodexFleetError(ErrorCodes.STATE, 'disk full');
    },
    async loadJob() {
      throw new CodexFleetError(ErrorCodes.NOT_FOUND, 'job not found');
    },
    async listJobs() {
      return [];
    },
  };
  const records = {
    writeTaskRecord() {
      recordWrites.push(1);
      return '/unused';
    },
    recordPath() {
      return '/unused';
    },
    readTaskRecord() {
      return {};
    },
  };
  const dispatcher = createDispatcher({
    config: { stateDir },
    deps: {
      store,
      records,
      logger: createLogger(),
      runCodex: async () => {
        runCalls += 1;
        throw new Error('must not run');
      },
      spawnImpl: () => {
        throw new Error('must not spawn');
      },
    },
  });

  await assertRejectsCode(
    dispatcher.dispatch({ cwd: workA, tasks: [{ prompt: 'will fail' }] }),
    ErrorCodes.STATE,
    /disk full/,
  );
  assert.equal(recordWrites.length, 0);
  assert.equal(runCalls, 0);
  assert.deepEqual(await dispatcher.list(), { jobs: [] });
});

test('record and later persistence failures are logged while the task still completes', async (t) => {
  const { stateDir, workA } = createSetup(t);
  const logger = createLogger();
  let saves = 0;
  const store = {
    saveJob() {
      saves += 1;
      if (saves > 1) throw new CodexFleetError(ErrorCodes.STATE, 'save failed');
    },
    async loadJob() {
      throw new CodexFleetError(ErrorCodes.NOT_FOUND, 'job not found');
    },
    async listJobs() {
      return [];
    },
  };
  let recordAttempts = 0;
  const records = {
    writeTaskRecord() {
      recordAttempts += 1;
      throw new CodexFleetError(ErrorCodes.STATE, 'record failed');
    },
    recordPath() {
      return '/unused';
    },
    readTaskRecord() {
      return {};
    },
  };
  const runCodex = async () => ({
    status: 'completed',
    exitCode: 0,
    signal: null,
    threadId: 'th-resilient',
    finalText: 'done anyway',
    usage: null,
    warnings: [],
    error: null,
    events: [],
  });
  const dispatcher = createDispatcher({
    config: { stateDir },
    deps: {
      store,
      records,
      runCodex,
      logger,
      spawnImpl: () => {
        throw new Error('must not spawn');
      },
    },
  });

  const job = await dispatcher.dispatch({
    cwd: workA,
    tasks: [{ prompt: 'resilient' }],
  });
  assert.equal(job.state, 'completed');
  assert.equal(job.tasks[0].status, 'completed');
  assert.equal(job.tasks[0].finalText, 'done anyway');
  assert.equal(job.tasks[0].recordPath, '');
  assert.equal(recordAttempts, 1);
  assert.ok(saves >= 3, `expected queued/running/completed save attempts, got ${saves}`);
  assert.ok(
    logger.warnings.some((message) => message.includes('failed to persist job') && message.includes('save failed')),
    `expected persistence warning, got: ${logger.warnings.join(' | ')}`,
  );
  assert.ok(
    logger.warnings.some((message) => message.includes('failed to write task record') && message.includes('record failed')),
    `expected record warning, got: ${logger.warnings.join(' | ')}`,
  );
});

test('jobId generation resolves collisions and honors injected now/random', async (t) => {
  const { stateDir, workA } = createSetup(t);
  const fixedNow = 1700000000000;
  const iso = new Date(fixedNow).toISOString();
  const baseId = `job-${fixedNow.toString(36)}-8000`;
  const runCodex = async () => ({
    status: 'completed',
    exitCode: 0,
    signal: null,
    threadId: 'th-x',
    finalText: 'ok',
    usage: null,
    warnings: [],
    error: null,
    events: [],
  });
  const dispatcher = createDispatcher({
    config: { stateDir },
    deps: {
      now: () => fixedNow,
      random: () => 0.5,
      runCodex,
      logger: createLogger(),
      spawnImpl: () => {
        throw new Error('must not spawn');
      },
    },
  });

  const first = await dispatcher.dispatch({ cwd: workA, tasks: [{ prompt: 'first' }] });
  assert.equal(first.jobId, baseId);
  assert.equal(first.createdAt, iso);
  assert.equal(first.tasks[0].startedAt, iso);
  assert.equal(first.tasks[0].finishedAt, iso);
  assert.equal(first.tasks[0].durationMs, 0);

  const second = await dispatcher.dispatch({ cwd: workA, tasks: [{ prompt: 'second' }] });
  assert.equal(second.jobId, `${baseId}-1`);
  assert.match(first.jobId, /^job-[a-z0-9-]{4,64}$/);
  assert.match(second.jobId, /^job-[a-z0-9-]{4,64}$/);
  assert.notEqual(first.jobId, second.jobId);

  const listed = await dispatcher.list();
  assert.equal(listed.jobs.length, 2);
  assert.deepEqual(
    listed.jobs.map((job) => job.jobId).sort(),
    [first.jobId, second.jobId].sort(),
  );
  assert.equal((await dispatcher.status({ jobId: second.jobId })).tasks[0].finalText, 'ok');
  assert.equal(readJson(jobFilePath(stateDir, baseId)).jobId, baseId);
  assert.equal(readJson(jobFilePath(stateDir, `${baseId}-1`)).jobId, `${baseId}-1`);
});
