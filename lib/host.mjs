/**
 * DSH host entry for dsh-codex-fleet.
 *
 * Mounts six tools (dispatch/status/message/read/list/cancel) through
 * ctx.tools.register and returns a dispose() that unregisters all of them.
 * Configuration is normalized before any dispatcher is created; the default
 * dispatcher module is imported lazily so importing this module never spawns
 * codex or touches the filesystem.
 */
import { normalizeConfig, MAX_TASKS_PER_DISPATCH, MAX_CONCURRENCY, assertBatchInputBytes } from './config.mjs';
import { CodexFleetError, ErrorCodes, toFailure } from './errors.mjs';

export const name = 'dsh-codex-fleet';
export const inject = Object.freeze(['tools']);

export const SANDBOX_MODES = Object.freeze([
  'read-only',
  'workspace-write',
  'dangerously-bypass-approvals-and-sandbox',
]);

const MAX_LIST_LIMIT = 100;
const MAX_PROMPT_CHARS = 200000;
const MAX_OPTION_CHARS = 4096;

const VIEW_MODES = Object.freeze(['summary', 'full']);

const output = {
  schema: {
    type: 'object',
    required: ['ok'],
    additionalProperties: true,
    properties: {
      ok: { type: 'boolean' },
      code: { type: 'string' },
      message: { type: 'string' },
    },
  },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
};

const PROMPT_SCHEMA = Object.freeze({
  type: 'string',
  minLength: 1,
  maxLength: MAX_PROMPT_CHARS,
  description: '任务提示词（非空，最多 200000 字符）',
});

const SANDBOX_SCHEMA = Object.freeze({
  type: 'string',
  enum: [...SANDBOX_MODES],
  description: 'Codex sandbox 模式',
});

const TIMEOUT_SCHEMA = Object.freeze({
  type: 'number',
  exclusiveMinimum: 0,
  description: '超时毫秒数（正数）',
});

const DISPATCH_TASK_SCHEMA = Object.freeze({
  type: 'object',
  required: ['prompt'],
  additionalProperties: false,
  properties: {
    name: { type: 'string', description: '任务显示名称' },
    prompt: PROMPT_SCHEMA,
    cwd: { type: 'string', description: '任务工作目录' },
    model: { type: 'string', description: 'Codex 模型' },
    reasoningEffort: { type: 'string', description: 'Codex 推理强度' },
    sandbox: SANDBOX_SCHEMA,
    timeoutMs: TIMEOUT_SCHEMA,
    outputSchemaPath: { type: 'string', minLength: 1, description: '结构化输出 schema 文件路径' },
  },
});

const DISPATCH_PARAMETERS = Object.freeze({
  type: 'object',
  required: ['tasks'],
  additionalProperties: false,
  properties: {
    tasks: {
      type: 'array',
      minItems: 1,
      maxItems: MAX_TASKS_PER_DISPATCH,
      items: DISPATCH_TASK_SCHEMA,
      description: '逻辑任务列表（1–500 个，实际并发受配置限制）',
    },
    cwd: { type: 'string', description: '默认工作目录' },
    concurrency: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_CONCURRENCY,
      description: '并发任务数（1–16）',
    },
    sandbox: SANDBOX_SCHEMA,
    model: { type: 'string', description: '默认 Codex 模型' },
    reasoningEffort: { type: 'string', description: '默认推理强度' },
    timeoutMs: TIMEOUT_SCHEMA,
    wait: { type: 'boolean', default: true, description: '是否等待全部任务完成' },
  },
});

const STATUS_PARAMETERS = Object.freeze({
  type: 'object',
  required: ['jobId'],
  additionalProperties: false,
  properties: {
    jobId: { type: 'string', minLength: 1, description: '派发返回的 jobId' },
  },
});

const MESSAGE_PARAMETERS = Object.freeze({
  type: 'object',
  required: ['threadId', 'prompt'],
  additionalProperties: false,
  properties: {
    threadId: { type: 'string', minLength: 1, description: '要续发的 Codex 会话 threadId' },
    prompt: PROMPT_SCHEMA,
    cwd: { type: 'string', description: '工作目录' },
    sandbox: SANDBOX_SCHEMA,
    model: { type: 'string', description: 'Codex 模型' },
    reasoningEffort: { type: 'string', description: '推理强度' },
    timeoutMs: TIMEOUT_SCHEMA,
    wait: { type: 'boolean', default: true, description: '是否等待续发完成' },
  },
});

const READ_PARAMETERS = Object.freeze({
  type: 'object',
  required: ['jobId'],
  additionalProperties: false,
  properties: {
    jobId: { type: 'string', minLength: 1, description: '派发返回的 jobId' },
    taskId: { type: 'string', minLength: 1, description: '任务 id（省略时取第一个任务）' },
    view: {
      type: 'string',
      enum: [...VIEW_MODES],
      default: 'summary',
      description: '记录视图：summary 或 full',
    },
    start: { type: 'integer', minimum: 0, description: '记录起始偏移（>=0）' },
    end: { type: 'integer', minimum: 0, description: '记录结束偏移（>=0）' },
  },
});

const LIST_PARAMETERS = Object.freeze({
  type: 'object',
  additionalProperties: false,
  properties: {
    limit: {
      type: 'integer',
      minimum: 1,
      maximum: MAX_LIST_LIMIT,
      default: 20,
      description: '返回的 job 数量（1–100，默认 20）',
    },
  },
});

const CANCEL_PARAMETERS = Object.freeze({
  type: 'object',
  required: ['jobId'],
  additionalProperties: false,
  properties: {
    jobId: { type: 'string', minLength: 1, description: '要取消的 jobId' },
  },
});

const DISPATCH_KEYS = new Set([
  'tasks', 'cwd', 'concurrency', 'sandbox', 'model', 'reasoningEffort', 'timeoutMs', 'wait',
]);
const DISPATCH_TASK_KEYS = new Set([
  'name', 'prompt', 'cwd', 'model', 'reasoningEffort', 'sandbox', 'timeoutMs', 'outputSchemaPath',
]);
const STATUS_KEYS = new Set(['jobId']);
const MESSAGE_KEYS = new Set([
  'threadId', 'prompt', 'cwd', 'sandbox', 'model', 'reasoningEffort', 'timeoutMs', 'wait',
]);
const READ_KEYS = new Set(['jobId', 'taskId', 'view', 'start', 'end']);
const LIST_KEYS = new Set(['limit']);
const CANCEL_KEYS = new Set(['jobId']);

function inputError(message) {
  return new CodexFleetError(ErrorCodes.INPUT, message);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function expectArgs(args, label) {
  if (args === undefined || args === null) return {};
  if (!isPlainObject(args)) throw inputError(label + ' 必须是对象');
  return args;
}

function checkKeys(object, allowed, label) {
  for (const key of Object.keys(object)) {
    if (object[key] === undefined) continue;
    if (!allowed.has(key)) throw inputError(label + ' 包含未知参数 ' + key);
  }
}

function requireString(object, key, { label = key, maxLength } = {}) {
  const value = object[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw inputError(label + ' 必须是非空字符串');
  }
  if (maxLength !== undefined && value.length > maxLength) {
    throw inputError(label + ' 不能超过 ' + maxLength + ' 个字符');
  }
  return value;
}

function optionalString(object, key, { label = key, nonEmpty = false, maxLength = MAX_OPTION_CHARS } = {}) {
  const value = object[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw inputError(label + ' 必须是字符串');
  if (nonEmpty && value.trim().length === 0) throw inputError(label + ' 必须是非空字符串');
  if (maxLength !== undefined && value.length > maxLength) {
    throw inputError(label + ' 不能超过 ' + maxLength + ' 个字符');
  }
  return value;
}

function optionalBoolean(object, key, { label = key } = {}) {
  const value = object[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw inputError(label + ' 必须是布尔值');
  return value;
}

function optionalInteger(object, key, { label = key, minimum, maximum } = {}) {
  const value = object[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw inputError(label + ' 必须是整数');
  }
  if (minimum !== undefined && value < minimum) {
    throw inputError(label + ' 不能小于 ' + minimum);
  }
  if (maximum !== undefined && value > maximum) {
    throw inputError(label + ' 不能大于 ' + maximum);
  }
  return value;
}

function optionalPositiveNumber(object, key, { label = key } = {}) {
  const value = object[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw inputError(label + ' 必须是正数');
  }
  return value;
}

function optionalEnum(object, key, allowed, { label = key } = {}) {
  const value = object[key];
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !allowed.includes(value)) {
    throw inputError(label + ' 必须是 ' + allowed.join('、') + ' 之一');
  }
  return value;
}

function copyDefined(object) {
  const result = {};
  for (const [key, value] of Object.entries(object)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function validateDispatchArgs(args, config) {
  const object = expectArgs(args, 'dispatch 参数');
  checkKeys(object, DISPATCH_KEYS, 'dispatch 参数');
  if (!Array.isArray(object.tasks)) throw inputError('tasks 必须是数组');
  const maxTasks = Math.min(MAX_TASKS_PER_DISPATCH, config.maxTasksPerDispatch);
  if (object.tasks.length < 1) throw inputError('tasks 至少需要 1 个任务');
  if (object.tasks.length > maxTasks) throw inputError('tasks 最多允许 ' + maxTasks + ' 个任务');
  object.tasks.forEach((task, index) => {
    const label = 'tasks[' + index + ']';
    if (!isPlainObject(task)) throw inputError(label + ' 必须是对象');
    checkKeys(task, DISPATCH_TASK_KEYS, label);
    requireString(task, 'prompt', { label: label + '.prompt', maxLength: MAX_PROMPT_CHARS });
    optionalString(task, 'name', { label: label + '.name' });
    optionalString(task, 'cwd', { label: label + '.cwd' });
    optionalString(task, 'model', { label: label + '.model' });
    optionalString(task, 'reasoningEffort', { label: label + '.reasoningEffort' });
    optionalEnum(task, 'sandbox', SANDBOX_MODES, { label: label + '.sandbox' });
    optionalPositiveNumber(task, 'timeoutMs', { label: label + '.timeoutMs' });
    optionalString(task, 'outputSchemaPath', { label: label + '.outputSchemaPath', nonEmpty: true });
  });
  optionalString(object, 'cwd');
  assertBatchInputBytes(object.tasks);
  optionalInteger(object, 'concurrency', { minimum: 1, maximum: config.maxConcurrency });
  optionalEnum(object, 'sandbox', SANDBOX_MODES);
  optionalString(object, 'model');
  optionalString(object, 'reasoningEffort');
  optionalPositiveNumber(object, 'timeoutMs');
  optionalBoolean(object, 'wait');
  return copyDefined(object);
}

function validateStatusArgs(args) {
  const object = expectArgs(args, 'status 参数');
  checkKeys(object, STATUS_KEYS, 'status 参数');
  requireString(object, 'jobId');
  return copyDefined(object);
}

function validateMessageArgs(args) {
  const object = expectArgs(args, 'message 参数');
  checkKeys(object, MESSAGE_KEYS, 'message 参数');
  requireString(object, 'threadId');
  requireString(object, 'prompt', { maxLength: MAX_PROMPT_CHARS });
  optionalString(object, 'cwd');
  optionalEnum(object, 'sandbox', SANDBOX_MODES);
  optionalString(object, 'model');
  optionalString(object, 'reasoningEffort');
  optionalPositiveNumber(object, 'timeoutMs');
  optionalBoolean(object, 'wait');
  return copyDefined(object);
}

function validateReadArgs(args) {
  const object = expectArgs(args, 'read 参数');
  checkKeys(object, READ_KEYS, 'read 参数');
  requireString(object, 'jobId');
  optionalString(object, 'taskId', { nonEmpty: true });
  optionalEnum(object, 'view', VIEW_MODES);
  optionalInteger(object, 'start', { minimum: 0 });
  optionalInteger(object, 'end', { minimum: 0 });
  return copyDefined(object);
}

function validateListArgs(args) {
  const object = expectArgs(args, 'list 参数');
  checkKeys(object, LIST_KEYS, 'list 参数');
  optionalInteger(object, 'limit', { minimum: 1, maximum: MAX_LIST_LIMIT });
  return copyDefined(object);
}

function validateCancelArgs(args) {
  const object = expectArgs(args, 'cancel 参数');
  checkKeys(object, CANCEL_KEYS, 'cancel 参数');
  requireString(object, 'jobId');
  return copyDefined(object);
}

/**
 * Mount the plugin: normalize config, resolve the dispatcher (injected stub or
 * lazily imported default), register six tools, and return dispose().
 */
export async function mountCodexFleet(ctx, rawConfig, deps = {}) {
  if (typeof ctx?.tools?.register !== 'function') {
    throw new CodexFleetError(ErrorCodes.CONFIG, 'ctx.tools.register 不可用（inject 需含 tools）');
  }
  if (deps !== undefined && deps !== null && (!isPlainObject(deps))) {
    throw new CodexFleetError(ErrorCodes.CONFIG, 'deps 必须是对象');
  }
  const options = deps ?? {};
  const config = normalizeConfig(rawConfig);

  let dispatcher = options.dispatcher;
  if (dispatcher === undefined || dispatcher === null) {
    const module = await import('./dispatcher.mjs');
    const createDispatcher = module.createDispatcher ?? module.default?.createDispatcher;
    if (typeof createDispatcher !== 'function') {
      throw new CodexFleetError(ErrorCodes.CONFIG, 'dispatcher 模块缺少 createDispatcher');
    }
    dispatcher = createDispatcher({ config, deps: options });
  }

  function callDispatcher(method, payload) {
    if (!dispatcher || typeof dispatcher[method] !== 'function') {
      throw new CodexFleetError(ErrorCodes.STATE, 'dispatcher 缺少方法 ' + method);
    }
    return dispatcher[method](payload);
  }

  function mapFailure(error) {
    const failure = toFailure(error, ErrorCodes.STATE);
    if (error instanceof CodexFleetError) return failure;
    // Contract: anything that is not a CodexFleetError maps to STATE, even if
    // an arbitrary thrown object happens to carry a matching code property.
    return { ok: false, code: ErrorCodes.STATE, message: failure.message };
  }

  function guarded(handler) {
    return async (args) => {
      try {
        const result = await handler(args);
        return { ok: true, ...(result ?? {}) };
      } catch (error) {
        return mapFailure(error);
      }
    };
  }

  const definitions = [
    {
      name: 'codex_fleet_dispatch',
      description: '排队派发 1–500 个 Codex CLI 逻辑子任务（实际并发受配置限制）；默认等待全部完成并返回 Job（可用 wait=false 后台执行）。',
      parameters: DISPATCH_PARAMETERS,
      execute: guarded(async (args) => callDispatcher('dispatch', validateDispatchArgs(args, config))),
    },
    {
      name: 'codex_fleet_status',
      description: '查询一个派发 job 的当前状态与任务详情（只读）。',
      parameters: STATUS_PARAMETERS,
      execute: guarded(async (args) => callDispatcher('status', validateStatusArgs(args))),
    },
    {
      name: 'codex_fleet_message',
      description: '向已有 Codex 会话 threadId 续发一条消息（单任务 Job，threadId 不变）。',
      parameters: MESSAGE_PARAMETERS,
      execute: guarded(async (args) => callDispatcher('message', validateMessageArgs(args))),
    },
    {
      name: 'codex_fleet_read',
      description: '读取一个 job 的任务会话记录（只读）；默认 view=summary，可选分页 start/end。',
      parameters: READ_PARAMETERS,
      execute: guarded(async (args) => callDispatcher('read', validateReadArgs(args))),
    },
    {
      name: 'codex_fleet_list',
      description: '列出最近的派发 job（只读），limit 1–100，默认 20。',
      parameters: LIST_PARAMETERS,
      execute: guarded(async (args) => callDispatcher('list', validateListArgs(args))),
    },
    {
      name: 'codex_fleet_cancel',
      description: '取消一个 job：正在运行的任务通过 kill 信号终止，排队任务不再启动。',
      parameters: CANCEL_PARAMETERS,
      execute: guarded(async (args) => callDispatcher('cancel', validateCancelArgs(args))),
    },
  ];

  const disposers = [];
  try {
    for (const definition of definitions) {
      const unregister = ctx.tools.register({
        name: definition.name,
        description: definition.description,
        parameters: definition.parameters,
        output,
        execute: definition.execute,
      });
      if (typeof unregister === 'function') disposers.push(unregister);
    }
  } catch (error) {
    for (const unregister of disposers.reverse()) {
      try { unregister(); } catch { /* already gone */ }
    }
    throw error;
  }

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const unregister of disposers.reverse()) {
      try { unregister(); } catch { /* already gone */ }
    }
  };
  return dispose;
}

export function apply(ctx, config, deps) {
  ctx.effect(() => mountCodexFleet(ctx, config, deps));
}
