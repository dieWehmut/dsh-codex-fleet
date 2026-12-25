/**
 * Configuration normalization for dsh-codex-fleet.
 *
 * normalizeConfig() validates every field strictly (no coercion) and returns a
 * fresh plain object containing only the contract fields. Validation failures
 * throw CodexFleetError with code CONFIG.
 */
import { isAbsolute, resolve } from 'node:path';
import { CodexFleetError, ErrorCodes } from './errors.mjs';

const SANDBOX_MODES = Object.freeze([
  'read-only',
  'workspace-write',
  'dangerously-bypass-approvals-and-sandbox',
]);

export const MAX_TASKS_PER_DISPATCH = 500;
export const MAX_CONCURRENCY = 16;
export const MAX_BATCH_INPUT_BYTES = 8 * 1024 * 1024;

// The count bound is independent of the aggregate byte and active-worker bounds.
export function assertBatchInputBytes(tasks) {
  let total = 2;
  for (const task of tasks) {
    let text;
    try { text = JSON.stringify(task); } catch {
      throw new CodexFleetError(ErrorCodes.INPUT, "tasks must be JSON-serializable");
    }
    if (typeof text !== "string") throw new CodexFleetError(ErrorCodes.INPUT, "tasks must be JSON-serializable");
    total += Buffer.byteLength(text, "utf8") + 1;
    if (total > MAX_BATCH_INPUT_BYTES) throw new CodexFleetError(ErrorCodes.INPUT, "aggregate batch input exceeds 8 MiB");
  }
}

export const defaultConfig = Object.freeze({
  stateDir: '/root/.dsh/state/codex-fleet',
  codexBin: 'codex',
  defaultCwd: '',
  defaultModel: '',
  defaultReasoningEffort: '',
  defaultSandbox: 'read-only',
  defaultTimeoutMs: 600000,
  maxConcurrency: 4,
  maxTasksPerDispatch: MAX_TASKS_PER_DISPATCH,
  allowDangerousSandbox: false,
});

function fail(message) {
  throw new CodexFleetError(ErrorCodes.CONFIG, message);
}

function textValue(value, fallback, field) {
  if (value === undefined) return fallback;
  if (typeof value !== 'string') fail(`${field} 必须是字符串`);
  if (value.includes('\0')) fail(`${field} 不能包含空字符`);
  return value.trim();
}

function boolValue(value, fallback, field) {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') fail(`${field} 必须是布尔值`);
  return value;
}

function boundedInteger(value, fallback, field, min, max) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    fail(`${field} 必须是 ${min}..${max} 的整数`);
  }
  return value;
}

function positiveNumber(value, fallback, field) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    fail(`${field} 必须是正数`);
  }
  return value;
}

/**
 * @param {object} [input] Raw plugin configuration (missing fields take defaults).
 * @param {object} [options] Reserved for forward-compatible injection points.
 * @returns {object} Config with exactly the contract fields.
 */
export function normalizeConfig(input = {}, options = {}) {
  const raw = input === undefined || input === null ? {} : input;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    fail('插件配置必须是对象');
  }
  void options;

  const stateDirInput = textValue(raw.stateDir, defaultConfig.stateDir, 'stateDir');
  if (!stateDirInput) fail('stateDir 不能为空');
  if (!isAbsolute(stateDirInput)) fail('stateDir 必须是绝对路径');
  const stateDir = resolve(stateDirInput);

  const codexBin = textValue(raw.codexBin, defaultConfig.codexBin, 'codexBin');
  if (!codexBin) fail('codexBin 不能为空');

  const defaultCwd = textValue(raw.defaultCwd, defaultConfig.defaultCwd, 'defaultCwd');
  const defaultModel = textValue(raw.defaultModel, defaultConfig.defaultModel, 'defaultModel');
  const defaultReasoningEffort = textValue(
    raw.defaultReasoningEffort,
    defaultConfig.defaultReasoningEffort,
    'defaultReasoningEffort',
  );

  const defaultSandbox = textValue(raw.defaultSandbox, defaultConfig.defaultSandbox, 'defaultSandbox');
  if (!SANDBOX_MODES.includes(defaultSandbox)) {
    fail(`defaultSandbox 必须是 ${SANDBOX_MODES.join('、')} 之一`);
  }

  const defaultTimeoutMs = positiveNumber(
    raw.defaultTimeoutMs,
    defaultConfig.defaultTimeoutMs,
    'defaultTimeoutMs',
  );
  const maxConcurrency = boundedInteger(
    raw.maxConcurrency,
    defaultConfig.maxConcurrency,
    'maxConcurrency',
    1,
    MAX_CONCURRENCY,
  );
  const maxTasksPerDispatch = boundedInteger(
    raw.maxTasksPerDispatch,
    defaultConfig.maxTasksPerDispatch,
    'maxTasksPerDispatch',
    1,
    MAX_TASKS_PER_DISPATCH,
  );
  const allowDangerousSandbox = boolValue(
    raw.allowDangerousSandbox,
    defaultConfig.allowDangerousSandbox,
    'allowDangerousSandbox',
  );

  return {
    stateDir,
    codexBin,
    defaultCwd,
    defaultModel,
    defaultReasoningEffort,
    defaultSandbox,
    defaultTimeoutMs,
    maxConcurrency,
    maxTasksPerDispatch,
    allowDangerousSandbox,
  };
}

export const Config = Object.freeze({
  '~standard': Object.freeze({
    version: 1,
    vendor: 'dsh-codex-fleet',
    validate(input) {
      try {
        return { value: normalizeConfig(input) };
      } catch (error) {
        return {
          issues: [
            {
              message:
                error instanceof CodexFleetError ? error.message : '插件配置无效',
            },
          ],
        };
      }
    },
  }),
});
