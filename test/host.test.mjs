import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { name, inject, apply, mountCodexFleet } from '../lib/host.mjs';
import { CodexFleetError, ErrorCodes } from '../lib/errors.mjs';

const TOOL_NAMES = [
  'codex_fleet_dispatch',
  'codex_fleet_status',
  'codex_fleet_message',
  'codex_fleet_read',
  'codex_fleet_list',
  'codex_fleet_cancel',
];
const SANDBOX_MODES = ['read-only', 'workspace-write', 'dangerously-bypass-approvals-and-sandbox'];
const METHODS = ['dispatch', 'status', 'message', 'read', 'list', 'cancel'];
const TEST_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-host-'));
after(() => fs.rmSync(TEST_STATE_DIR, { recursive: true, force: true }));

function makeCtx({ failOnRegister = 0 } = {}) {
  const tools = new Map();
  const unregistered = [];
  const effects = [];
  let registerCount = 0;
  let savedDisposer;
  const ctx = {
    tools: {
      register(definition) {
        registerCount += 1;
        if (failOnRegister > 0 && registerCount === failOnRegister) {
          throw new Error('register boom #' + registerCount);
        }
        if (tools.has(definition.name)) throw new Error('duplicate tool ' + definition.name);
        tools.set(definition.name, definition);
        let active = true;
        return () => {
          if (!active) return;
          active = false;
          tools.delete(definition.name);
          unregistered.push(definition.name);
        };
      },
    },
    effect(fn) {
      effects.push(fn);
      const disposer = fn();
      savedDisposer = disposer;
      return disposer;
    },
  };
  return {
    ctx,
    tools,
    unregistered,
    effects,
    get disposer() { return savedDisposer; },
  };
}

function makeStub(handlers = {}) {
  const calls = [];
  const dispatcher = {};
  for (const method of METHODS) {
    dispatcher[method] = async (args) => {
      calls.push({ method, args });
      if (Object.prototype.hasOwnProperty.call(handlers, method)) {
        const handler = handlers[method];
        return typeof handler === 'function' ? handler(args) : handler;
      }
      return { stub: method };
    };
  }
  return { dispatcher, calls };
}

async function mount(handlers = {}, rawConfig = {}) {
  const fake = makeCtx();
  const stub = makeStub(handlers);
  const dispose = await mountCodexFleet(
    fake.ctx,
    { stateDir: TEST_STATE_DIR, ...rawConfig },
    { dispatcher: stub.dispatcher },
  );
  assert.equal(fake.tools.size, 6);
  const exec = (toolName, args) => {
    const tool = fake.tools.get(toolName);
    assert.ok(tool, '工具已注册: ' + toolName);
    return tool.execute(args);
  };
  return { ...fake, dispose, exec, calls: stub.calls, dispatcher: stub.dispatcher };
}

function assertInputFailure(result, label = '') {
  assert.equal(result.ok, false, label + ' ok 应为 false');
  assert.equal(result.code, ErrorCodes.INPUT, label + ' code 应为 INPUT');
  assert.equal(typeof result.message, 'string', label + ' message 应为字符串');
  assert.ok(result.message.length > 0, label + ' message 不应为空');
}

test('name 与 inject 导出契约值', () => {
  assert.equal(name, 'dsh-codex-fleet');
  assert.deepEqual([...inject], ['tools']);
  assert.ok(Object.isFrozen(inject));
});

test('mountCodexFleet 注册六工具且 schema 符合契约', async () => {
  const env = await mount();
  assert.deepEqual([...env.tools.keys()], TOOL_NAMES);
  for (const toolName of TOOL_NAMES) {
    const tool = env.tools.get(toolName);
    assert.equal(typeof tool.description, 'string', toolName + ' description');
    assert.ok(tool.description.length > 0, toolName + ' description 非空');
    assert.equal(typeof tool.execute, 'function', toolName + ' execute');
    assert.equal(tool.output.schema.type, 'object', toolName + ' output type');
    assert.deepEqual(tool.output.schema.required, ['ok'], toolName + ' output required');
    assert.equal(tool.output.schema.additionalProperties, true, toolName + ' output additionalProperties');
    assert.deepEqual(
      tool.output.render({}, { ok: true, jobId: 'job-abc1-2b' }),
      [{ type: 'text', text: JSON.stringify({ ok: true, jobId: 'job-abc1-2b' }) }],
      toolName + ' render',
    );
    assert.equal(tool.parameters.type, 'object', toolName + ' parameters type');
    assert.equal(tool.parameters.additionalProperties, false, toolName + ' additionalProperties');
  }

  const dispatch = env.tools.get('codex_fleet_dispatch').parameters;
  assert.deepEqual(dispatch.required, ['tasks']);
  assert.equal(dispatch.properties.tasks.type, 'array');
  assert.equal(dispatch.properties.tasks.minItems, 1);
  assert.equal(dispatch.properties.tasks.maxItems, 500);
  const task = dispatch.properties.tasks.items;
  assert.equal(task.type, 'object');
  assert.equal(task.additionalProperties, false);
  assert.deepEqual(task.required, ['prompt']);
  assert.equal(task.properties.prompt.type, 'string');
  assert.equal(task.properties.prompt.minLength, 1);
  assert.equal(task.properties.prompt.maxLength, 200000);
  assert.deepEqual(task.properties.sandbox.enum, SANDBOX_MODES);
  assert.equal(task.properties.timeoutMs.type, 'number');
  assert.equal(task.properties.timeoutMs.exclusiveMinimum, 0);
  for (const key of ['name', 'cwd', 'model', 'reasoningEffort', 'outputSchemaPath']) {
    assert.equal(task.properties[key].type, 'string', 'task.' + key);
  }
  assert.equal(dispatch.properties.concurrency.type, 'integer');
  assert.equal(dispatch.properties.concurrency.minimum, 1);
  assert.equal(dispatch.properties.concurrency.maximum, 16);
  assert.deepEqual(dispatch.properties.sandbox.enum, SANDBOX_MODES);
  assert.equal(dispatch.properties.wait.type, 'boolean');
  assert.equal(dispatch.properties.wait.default, true);
  assert.equal(dispatch.properties.timeoutMs.type, 'number');
  assert.equal(dispatch.properties.timeoutMs.exclusiveMinimum, 0);
  for (const key of ['cwd', 'model', 'reasoningEffort']) {
    assert.equal(dispatch.properties[key].type, 'string', 'dispatch.' + key);
  }

  const status = env.tools.get('codex_fleet_status').parameters;
  assert.deepEqual(status.required, ['jobId']);
  assert.equal(status.properties.jobId.type, 'string');

  const message = env.tools.get('codex_fleet_message').parameters;
  assert.deepEqual(message.required, ['threadId', 'prompt']);
  assert.equal(message.properties.threadId.type, 'string');
  assert.equal(message.properties.prompt.type, 'string');
  assert.equal(message.properties.prompt.maxLength, 200000);
  assert.deepEqual(message.properties.sandbox.enum, SANDBOX_MODES);
  assert.equal(message.properties.wait.default, true);
  for (const key of ['cwd', 'model', 'reasoningEffort']) {
    assert.equal(message.properties[key].type, 'string', 'message.' + key);
  }

  const read = env.tools.get('codex_fleet_read').parameters;
  assert.deepEqual(read.required, ['jobId']);
  assert.equal(read.properties.jobId.type, 'string');
  assert.equal(read.properties.taskId.type, 'string');
  assert.deepEqual(read.properties.view.enum, ['summary', 'full']);
  assert.equal(read.properties.view.default, 'summary');
  for (const key of ['start', 'end']) {
    assert.equal(read.properties[key].type, 'integer', 'read.' + key);
    assert.equal(read.properties[key].minimum, 0, 'read.' + key);
  }

  const list = env.tools.get('codex_fleet_list').parameters;
  assert.equal(list.properties.limit.type, 'integer');
  assert.equal(list.properties.limit.minimum, 1);
  assert.equal(list.properties.limit.maximum, 100);
  assert.equal(list.properties.limit.default, 20);
  assert.equal(list.required, undefined);

  const cancel = env.tools.get('codex_fleet_cancel').parameters;
  assert.deepEqual(cancel.required, ['jobId']);
  assert.equal(cancel.properties.jobId.type, 'string');
  env.dispose();
});

test('codex_fleet_dispatch 成功转发参数并返回 {ok:true,...result}', async () => {
  const job = { jobId: 'job-abc1-2b', kind: 'dispatch', state: 'completed', tasks: [{ taskId: 't1' }] };
  const env = await mount({ dispatch: job });
  const args = {
    tasks: [
      { name: 'a', prompt: 'hello', sandbox: 'workspace-write', timeoutMs: 5000 },
      { prompt: 'world', outputSchemaPath: '/tmp/schema.json' },
    ],
    cwd: '/tmp',
    concurrency: 2,
    sandbox: 'read-only',
    model: 'gpt-5',
    reasoningEffort: 'high',
    timeoutMs: 60000,
    wait: false,
  };
  const result = await env.exec('codex_fleet_dispatch', args);
  assert.deepEqual(result, { ok: true, ...job });
  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].method, 'dispatch');
  assert.deepEqual(env.calls[0].args, args);
  env.dispose();
});

test('codex_fleet_dispatch 边界值通过校验并到达 dispatcher', async () => {
  const env = await mount();
  const tasks500 = Array.from({ length: 500 }, (_, index) => ({ prompt: 'task-' + index }));
  let result = await env.exec('codex_fleet_dispatch', {
    tasks: tasks500,
    concurrency: 4,
    timeoutMs: 1,
    sandbox: 'dangerously-bypass-approvals-and-sandbox',
    wait: false,
  });
  assert.equal(result.ok, true);
  result = await env.exec('codex_fleet_dispatch', {
    tasks: [{ prompt: 'a'.repeat(200000), timeoutMs: 0.5, outputSchemaPath: '/tmp/x.json' }],
  });
  assert.equal(result.ok, true);
  assert.equal(env.calls.length, 2);
  env.dispose();
});

test('codex_fleet_dispatch 参数校验在调用 dispatcher 之前完成', async () => {
  const env = await mount();
  const invalidCases = [
    ['缺少 tasks', {}],
    ['tasks 非数组', { tasks: 'x' }],
    ['tasks 为空', { tasks: [] }],
    ['tasks 超过 500', { tasks: Array.from({ length: 501 }, (_, i) => ({ prompt: 'p' + i })) }],
    ['task 非对象', { tasks: ['x'] }],
    ['task 为 null', { tasks: [null] }],
    ['task 缺 prompt', { tasks: [{}] }],
    ['prompt 空白', { tasks: [{ prompt: '   ' }] }],
    ['prompt 类型错误', { tasks: [{ prompt: 123 }] }],
    ['prompt 过长', { tasks: [{ prompt: 'a'.repeat(200001) }] }],
    ['task 未知字段', { tasks: [{ prompt: 'ok', extra: true }] }],
    ['task sandbox 非法', { tasks: [{ prompt: 'ok', sandbox: 'full' }] }],
    ['task timeoutMs 非正', { tasks: [{ prompt: 'ok', timeoutMs: 0 }] }],
    ['task name 类型错误', { tasks: [{ prompt: 'ok', name: 3 }] }],
    ['task cwd 类型错误', { tasks: [{ prompt: 'ok', cwd: 3 }] }],
    ['task outputSchemaPath 空串', { tasks: [{ prompt: 'ok', outputSchemaPath: '' }] }],
    ['concurrency 过小', { tasks: [{ prompt: 'ok' }], concurrency: 0 }],
    ['concurrency 过大', { tasks: [{ prompt: 'ok' }], concurrency: 17 }],
    ['concurrency exceeds configured 4', { tasks: [{ prompt: 'ok' }], concurrency: 5 }],
    ['aggregate batch bytes', { tasks: Array.from({ length: 50 }, () => ({ prompt: 'x'.repeat(200000) })) }],
    ['concurrency 非整数', { tasks: [{ prompt: 'ok' }], concurrency: 1.5 }],
    ['sandbox 非法', { tasks: [{ prompt: 'ok' }], sandbox: 'full' }],
    ['timeoutMs 非正', { tasks: [{ prompt: 'ok' }], timeoutMs: -1 }],
    ['wait 类型错误', { tasks: [{ prompt: 'ok' }], wait: 'yes' }],
    ['未知顶层字段', { tasks: [{ prompt: 'ok' }], extra: 1 }],
    ['非对象参数', ['x']],
  ];
  for (const [label, args] of invalidCases) {
    const result = await env.exec('codex_fleet_dispatch', args);
    assertInputFailure(result, label);
    assert.equal(env.calls.length, 0, label + ' 不应调用 dispatcher');
  }
  env.dispose();

  const limited = await mount({}, { maxTasksPerDispatch: 2 });
  let result = await limited.exec('codex_fleet_dispatch', {
    tasks: [{ prompt: 'a' }, { prompt: 'b' }, { prompt: 'c' }],
  });
  assertInputFailure(result, '超过 config.maxTasksPerDispatch');
  assert.equal(limited.calls.length, 0);
  result = await limited.exec('codex_fleet_dispatch', { tasks: [{ prompt: 'a' }, { prompt: 'b' }] });
  assert.equal(result.ok, true);
  assert.equal(limited.calls.length, 1);
  limited.dispose();
});

test('codex_fleet_status 成功映射与参数校验', async () => {
  const job = { jobId: 'job-abc1-2b', kind: 'dispatch', state: 'running', tasks: [] };
  const env = await mount({ status: job });
  const result = await env.exec('codex_fleet_status', { jobId: 'job-abc1-2b' });
  assert.deepEqual(result, { ok: true, ...job });
  assert.deepEqual(env.calls, [{ method: 'status', args: { jobId: 'job-abc1-2b' } }]);
  env.dispose();

  const bad = await mount();
  for (const [label, args] of [
    ['缺少 jobId', {}],
    ['空 jobId', { jobId: '' }],
    ['空白 jobId', { jobId: '   ' }],
    ['jobId 类型错误', { jobId: 42 }],
    ['未知字段', { jobId: 'job-abc1-2b', extra: true }],
    ['非对象参数', 'job-abc1-2b'],
  ]) {
    const res = await bad.exec('codex_fleet_status', args);
    assertInputFailure(res, label);
  }
  assert.equal(bad.calls.length, 0);
  bad.dispose();
});

test('codex_fleet_message 成功映射与参数校验', async () => {
  const job = {
    jobId: 'job-def2-9c',
    kind: 'message',
    state: 'completed',
    tasks: [{ taskId: 't1', threadId: 'th-1' }],
  };
  const env = await mount({ message: job });
  const args = {
    threadId: 'th-1',
    prompt: '继续处理',
    cwd: '/tmp',
    sandbox: 'workspace-write',
    model: 'gpt-5',
    reasoningEffort: 'high',
    timeoutMs: 1234,
    wait: false,
  };
  const result = await env.exec('codex_fleet_message', args);
  assert.deepEqual(result, { ok: true, ...job });
  assert.deepEqual(env.calls, [{ method: 'message', args }]);
  env.dispose();

  const bad = await mount();
  for (const [label, args] of [
    ['缺 threadId', { prompt: 'x' }],
    ['缺 prompt', { threadId: 'th-1' }],
    ['threadId 为空', { threadId: '', prompt: 'x' }],
    ['threadId 类型错误', { threadId: 1, prompt: 'x' }],
    ['prompt 为空', { threadId: 'th-1', prompt: '' }],
    ['prompt 空白', { threadId: 'th-1', prompt: '   ' }],
    ['prompt 过长', { threadId: 'th-1', prompt: 'a'.repeat(200001) }],
    ['sandbox 非法', { threadId: 'th-1', prompt: 'x', sandbox: 'bad' }],
    ['timeoutMs 非正', { threadId: 'th-1', prompt: 'x', timeoutMs: 0 }],
    ['wait 类型错误', { threadId: 'th-1', prompt: 'x', wait: 'true' }],
    ['未知字段', { threadId: 'th-1', prompt: 'x', extra: 1 }],
  ]) {
    const res = await bad.exec('codex_fleet_message', args);
    assertInputFailure(res, label);
  }
  assert.equal(bad.calls.length, 0);
  bad.dispose();
});

test('codex_fleet_read 成功映射、边界值与参数校验', async () => {
  const payload = { jobId: 'job-abc1-2b', taskId: 't1', view: 'full', records: [{ type: 'agent_message' }], total: 1 };
  const env = await mount({ read: payload });
  const args = { jobId: 'job-abc1-2b', taskId: 't1', view: 'full', start: 2, end: 5 };
  let result = await env.exec('codex_fleet_read', args);
  assert.deepEqual(result, { ok: true, ...payload });
  assert.deepEqual(env.calls, [{ method: 'read', args }]);

  result = await env.exec('codex_fleet_read', { jobId: 'job-abc1-2b' });
  assert.equal(result.ok, true);
  assert.deepEqual(env.calls[1], { method: 'read', args: { jobId: 'job-abc1-2b' } });

  result = await env.exec('codex_fleet_read', { jobId: 'job-abc1-2b', view: 'summary', start: 0, end: 0 });
  assert.equal(result.ok, true);
  env.dispose();

  const bad = await mount();
  for (const [label, args] of [
    ['缺 jobId', {}],
    ['jobId 为空', { jobId: '' }],
    ['jobId 类型错误', { jobId: 5 }],
    ['view 非法', { jobId: 'job-abc1-2b', view: 'raw' }],
    ['start 负数', { jobId: 'job-abc1-2b', start: -1 }],
    ['start 非整数', { jobId: 'job-abc1-2b', start: 1.5 }],
    ['end 负数', { jobId: 'job-abc1-2b', end: -2 }],
    ['taskId 为空', { jobId: 'job-abc1-2b', taskId: '' }],
    ['taskId 类型错误', { jobId: 'job-abc1-2b', taskId: 7 }],
    ['未知字段', { jobId: 'job-abc1-2b', extra: true }],
  ]) {
    const res = await bad.exec('codex_fleet_read', args);
    assertInputFailure(res, label);
  }
  assert.equal(bad.calls.length, 0);
  bad.dispose();
});

test('codex_fleet_list 成功映射、边界值与参数校验', async () => {
  const payload = { jobs: [{ jobId: 'job-abc1-2b', state: 'completed' }] };
  const env = await mount({ list: payload });
  let result = await env.exec('codex_fleet_list', { limit: 5 });
  assert.deepEqual(result, { ok: true, ...payload });
  assert.deepEqual(env.calls[0], { method: 'list', args: { limit: 5 } });

  result = await env.exec('codex_fleet_list', {});
  assert.equal(result.ok, true);
  assert.deepEqual(env.calls[1], { method: 'list', args: {} });

  result = await env.exec('codex_fleet_list', { limit: 1 });
  assert.equal(result.ok, true);
  result = await env.exec('codex_fleet_list', { limit: 100 });
  assert.equal(result.ok, true);
  env.dispose();

  const bad = await mount();
  for (const [label, args] of [
    ['limit 过小', { limit: 0 }],
    ['limit 过大', { limit: 101 }],
    ['limit 非整数', { limit: 1.5 }],
    ['limit 类型错误', { limit: '10' }],
    ['limit 为 null', { limit: null }],
    ['未知字段', { extra: 1 }],
    ['非对象参数', 42],
  ]) {
    const res = await bad.exec('codex_fleet_list', args);
    assertInputFailure(res, label);
  }
  assert.equal(bad.calls.length, 0);
  bad.dispose();
});

test('codex_fleet_cancel 成功映射与参数校验', async () => {
  const payload = { jobId: 'job-abc1-2b', state: 'cancelled', cancelledTaskIds: ['t1', 't2'] };
  const env = await mount({ cancel: payload });
  const result = await env.exec('codex_fleet_cancel', { jobId: 'job-abc1-2b' });
  assert.deepEqual(result, { ok: true, ...payload });
  assert.deepEqual(env.calls, [{ method: 'cancel', args: { jobId: 'job-abc1-2b' } }]);
  env.dispose();

  const bad = await mount();
  for (const [label, args] of [
    ['缺 jobId', {}],
    ['jobId 为空', { jobId: '' }],
    ['jobId 类型错误', { jobId: 9 }],
    ['未知字段', { jobId: 'job-abc1-2b', extra: true }],
  ]) {
    const res = await bad.exec('codex_fleet_cancel', args);
    assertInputFailure(res, label);
  }
  assert.equal(bad.calls.length, 0);
  bad.dispose();
});

test('错误映射：CodexFleetError 保留 code/message，其余错误统一为 STATE', async () => {
  const env = await mount({
    dispatch: () => { throw new Error('spawn exploded'); },
    status: () => { throw new CodexFleetError(ErrorCodes.NOT_FOUND, '找不到 job'); },
    message: () => { throw new CodexFleetError(ErrorCodes.CODEX, 'codex 失败'); },
    read: () => { throw new Error('读取记录失败'); },
    list: () => { throw 'raw string failure'; },
    cancel: () => { throw { code: ErrorCodes.TIMEOUT, message: 'object failure' }; },
  });

  let result = await env.exec('codex_fleet_dispatch', { tasks: [{ prompt: 'x' }] });
  assert.deepEqual(result, { ok: false, code: 'STATE', message: 'spawn exploded' });

  result = await env.exec('codex_fleet_status', { jobId: 'job-abc1-2b' });
  assert.deepEqual(result, { ok: false, code: 'NOT_FOUND', message: '找不到 job' });

  result = await env.exec('codex_fleet_message', { threadId: 'th-1', prompt: 'x' });
  assert.deepEqual(result, { ok: false, code: 'CODEX', message: 'codex 失败' });

  result = await env.exec('codex_fleet_read', { jobId: 'job-abc1-2b' });
  assert.deepEqual(result, { ok: false, code: 'STATE', message: '读取记录失败' });

  result = await env.exec('codex_fleet_list', {});
  assert.deepEqual(result, { ok: false, code: 'STATE', message: 'raw string failure' });

  result = await env.exec('codex_fleet_cancel', { jobId: 'job-abc1-2b' });
  assert.deepEqual(result, { ok: false, code: 'STATE', message: 'object failure' });
  env.dispose();
});

test('dispatcher 同步抛错也被拦截并映射', async () => {
  const env = await mount({
    status: () => { throw new CodexFleetError(ErrorCodes.CANCELLED, '已取消'); },
    list: () => { throw new Error('sync boom'); },
  });
  let result = await env.exec('codex_fleet_status', { jobId: 'job-abc1-2b' });
  assert.deepEqual(result, { ok: false, code: 'CANCELLED', message: '已取消' });
  result = await env.exec('codex_fleet_list', {});
  assert.deepEqual(result, { ok: false, code: 'STATE', message: 'sync boom' });
  env.dispose();
});

test('dispatcher 缺少方法时返回 STATE failure', async () => {
  const fake = makeCtx();
  const stub = makeStub();
  const partial = { status: stub.dispatcher.status };
  const dispose = await mountCodexFleet(
    fake.ctx,
    { stateDir: TEST_STATE_DIR },
    { dispatcher: partial },
  );
  const result = await fake.tools.get('codex_fleet_list').execute({});
  assert.equal(result.ok, false);
  assert.equal(result.code, 'STATE');
  assert.match(result.message, /dispatcher/);
  dispose();
});

test('dispose 注销全部六工具、幂等；注册失败时逆序回滚', async () => {
  const env = await mount();
  env.dispose();
  assert.deepEqual(env.unregistered, [...TOOL_NAMES].reverse());
  assert.equal(env.tools.size, 0);
  env.dispose();
  assert.equal(env.unregistered.length, 6);

  const failing = makeCtx({ failOnRegister: 3 });
  const stub = makeStub();
  await assert.rejects(
    mountCodexFleet(failing.ctx, { stateDir: TEST_STATE_DIR }, { dispatcher: stub.dispatcher }),
    /register boom #3/,
  );
  assert.deepEqual(failing.unregistered, ['codex_fleet_status', 'codex_fleet_dispatch']);
  assert.equal(failing.tools.size, 0);
  assert.equal(stub.calls.length, 0);
});

test('apply 通过 ctx.effect 挂载，disposer 注销六工具', async () => {
  const fake = makeCtx();
  const stub = makeStub();
  apply(fake.ctx, { stateDir: TEST_STATE_DIR }, { dispatcher: stub.dispatcher });
  assert.equal(fake.effects.length, 1);
  assert.equal(typeof fake.effects[0], 'function');
  const dispose = await fake.disposer;
  assert.equal(typeof dispose, 'function');
  assert.deepEqual([...fake.tools.keys()], TOOL_NAMES);
  dispose();
  assert.equal(fake.unregistered.length, 6);
  assert.equal(fake.tools.size, 0);
});

test('配置归一化先于注册；非法配置抛 CONFIG 且不注册工具', async () => {
  const fake = makeCtx();
  const stub = makeStub();
  await assert.rejects(
    mountCodexFleet(fake.ctx, { stateDir: 'relative/state' }, { dispatcher: stub.dispatcher }),
    (error) => error instanceof CodexFleetError && error.code === ErrorCodes.CONFIG,
  );
  assert.equal(fake.tools.size, 0);
  assert.equal(stub.calls.length, 0);

  await assert.rejects(
    mountCodexFleet({}, { stateDir: TEST_STATE_DIR }, { dispatcher: stub.dispatcher }),
    (error) => error instanceof CodexFleetError && error.code === ErrorCodes.CONFIG,
  );

  await assert.rejects(
    mountCodexFleet(fake.ctx, { stateDir: TEST_STATE_DIR }, []),
    (error) => error instanceof CodexFleetError && error.code === ErrorCodes.CONFIG,
  );
});

test('只读工具调用不写盘、仅调用对应 dispatcher 方法', async () => {
  const env = await mount({
    status: { jobId: 'job-abc1-2b', state: 'running' },
    read: { jobId: 'job-abc1-2b', records: [] },
    list: { jobs: [] },
  });
  const before = fs.readdirSync(TEST_STATE_DIR);
  await env.exec('codex_fleet_status', { jobId: 'job-abc1-2b' });
  await env.exec('codex_fleet_read', { jobId: 'job-abc1-2b' });
  await env.exec('codex_fleet_list', {});
  assert.deepEqual(fs.readdirSync(TEST_STATE_DIR), before);
  assert.deepEqual(env.calls.map((call) => call.method), ['status', 'read', 'list']);
  env.dispose();
});
