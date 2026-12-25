/**
 * Dispatcher for dsh-codex-fleet.
 *
 * Owns validation, the in-process concurrency pool, task lifecycle,
 * persistence (job store + task records), cancellation and reporting.
 * All external effects are injectable through deps so tests can run
 * without spawning a real codex binary.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn as nodeSpawn } from 'node:child_process';
import { ErrorCodes, CodexFleetError } from './errors.mjs';
import { normalizeConfig, MAX_TASKS_PER_DISPATCH, assertBatchInputBytes } from './config.mjs';
import { createJobStore, summarizeJob, JOB_ID_RE } from './jobs.mjs';
import { createRecordWriter, readTaskRecord } from './records.mjs';
import {
  SANDBOX_MODES,
  buildExecArgs,
  buildResumeArgs,
  parseCodexJsonl,
  runCodex as defaultRunCodex,
} from './codex-cli.mjs';

const DANGEROUS_SANDBOX = 'dangerously-bypass-approvals-and-sandbox';
const MAX_PROMPT_CHARS = 200000;
const MAX_OPTION_CHARS = 4096;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;
const LARGE_BATCH_THRESHOLD = 64;
const MAX_INITIAL_STATE_BYTES = 2 * 1024 * 1024;

// Bound only the job snapshot's duplicated result, not the per-task record.
function boundedText(value, bytes) {
  if (typeof value !== 'string') return value;
  const jsonBytes = (text) => Buffer.byteLength(JSON.stringify(text), 'utf8');
  if (jsonBytes(value) <= bytes) return value;
  const marker = ' [truncated snapshot; read task record if available]';
  let low = 0; let high = value.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (jsonBytes(value.slice(0, mid) + marker) <= bytes) low = mid;
    else high = mid - 1;
  }
  return value.slice(0, low) + marker;
}

function compactLargeResult(task) {
  task.finalText = boundedText(task.finalText, 4096);
  task.error = boundedText(task.error, 1024);
  task.warnings = task.warnings.slice(0, 4).map((v) => boundedText(String(v), 256));
  if (task.usage !== null && Buffer.byteLength(JSON.stringify(task.usage), 'utf8') > 1024) task.usage = null;
  if (typeof task.threadId === 'string' && Buffer.byteLength(JSON.stringify(task.threadId), 'utf8') > 256) task.threadId = null;
  if (typeof task.recordPath === 'string' && Buffer.byteLength(JSON.stringify(task.recordPath), 'utf8') > 1024) task.recordPath = '';
  if (typeof task.signal === 'string' && Buffer.byteLength(JSON.stringify(task.signal), 'utf8') > 128) task.signal = null;
  if (task.exitCode !== null && typeof task.exitCode !== 'number') task.exitCode = null;
}

function providerLimited(error) {
  return typeof error === 'string' && /(?:\b429\b|too many requests|rate[- ]limit(?:ed| exceeded| reached| hit)|quota exceeded|usage limit reached)/i.test(error);
}
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'timeout', 'cancelled']);
const RUN_STATUSES = new Set(['completed', 'failed', 'timeout']);

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function inputError(message) {
  return new CodexFleetError(ErrorCodes.INPUT, message);
}

function describeError(error) {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

function toIso(value) {
  const date = value instanceof Date
    ? value
    : new Date(typeof value === 'string' ? value : Number(value));
  if (Number.isNaN(date.getTime())) return new Date().toISOString();
  return date.toISOString();
}

function toMs(value) {
  const date = value instanceof Date
    ? value
    : new Date(typeof value === 'string' ? value : Number(value));
  if (Number.isNaN(date.getTime())) return Date.now();
  return date.getTime();
}

function cloneJob(job) {
  if (job.tasks.length <= LARGE_BATCH_THRESHOLD) return JSON.parse(JSON.stringify(job));
  const tasks = job.tasks.map((task) => { const copy = { ...task }; compactLargeResult(copy); return copy; });
  return JSON.parse(JSON.stringify({ ...job, tasks }));
}

function previewPrompt(prompt) {
  const singleLine = prompt.replace(/\s+/g, ' ').trim();
  return singleLine.length > 200 ? singleLine.slice(0, 200) : singleLine;
}

function defaultPathExists(target) {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function logWarn(logger, message) {
  try {
    if (logger && typeof logger.warn === 'function') logger.warn(message);
  } catch {
    /* logging must never break a dispatch */
  }
}

function logError(logger, message) {
  try {
    if (logger && typeof logger.error === 'function') logger.error(message);
  } catch {
    /* ignore */
  }
}

function makeJobId(value, randomValue) {
  const ts = Math.max(0, Math.floor(toMs(value))).toString(36) || '0';
  const raw = Number(randomValue);
  const bucket = Number.isFinite(raw) ? Math.abs(Math.floor(raw * 0x10000)) % 0x10000 : 0;
  return `job-${ts}-${bucket.toString(16).padStart(4, '0')}`;
}

function assertDepFunction(value, name) {
  if (value !== undefined && typeof value !== 'function') {
    throw new CodexFleetError(ErrorCodes.CONFIG, `deps.${name} must be a function`);
  }
}

/**
 * Create the dispatcher facade.
 *
 * @param {object} params
 * @param {object} params.config normalized (or raw) plugin config
 * @param {object} [params.deps] injectable dependencies
 * @returns {{dispatch: Function, status: Function, message: Function, read: Function, list: Function, cancel: Function}}
 */
export function createDispatcher({ config, deps = {} } = {}) {
  const cfg = normalizeConfig(config ?? {});
  const options = deps === undefined || deps === null ? {} : deps;
  if (!isPlainObject(options)) {
    throw new CodexFleetError(ErrorCodes.CONFIG, 'deps must be an object');
  }

  assertDepFunction(options.now, 'now');
  assertDepFunction(options.random, 'random');
  assertDepFunction(options.pathExists, 'pathExists');
  assertDepFunction(options.runCodex, 'runCodex');
  assertDepFunction(options.spawnImpl, 'spawnImpl');

  const nowFn = options.now ?? (() => Date.now());
  const randomFn = options.random ?? (() => Math.random());
  const logger = options.logger ?? console;
  const pathExistsFn = options.pathExists ?? defaultPathExists;
  const runCodexFn = options.runCodex ?? defaultRunCodex;
  const baseSpawn = options.spawnImpl ?? nodeSpawn;

  let store;
  if (options.store === undefined) {
    store = createJobStore({ stateDir: cfg.stateDir, now: nowFn, logger });
  } else if (typeof options.store === 'function') {
    store = options.store({ stateDir: cfg.stateDir, now: nowFn, logger });
  } else {
    store = options.store;
  }
  if (
    !store
    || typeof store.saveJob !== 'function'
    || typeof store.loadJob !== 'function'
    || typeof store.listJobs !== 'function'
  ) {
    throw new CodexFleetError(
      ErrorCodes.CONFIG,
      'deps.store must provide saveJob, loadJob and listJobs functions',
    );
  }

  let recordsObject = options.records;
  if (typeof recordsObject === 'function') {
    recordsObject = recordsObject({ stateDir: cfg.stateDir, now: nowFn });
  }
  if (recordsObject === undefined || recordsObject === null) recordsObject = {};
  if (!isPlainObject(recordsObject)) {
    throw new CodexFleetError(ErrorCodes.CONFIG, 'deps.records must be an object or factory function');
  }
  let writeRecordFn = typeof recordsObject.writeTaskRecord === 'function'
    ? recordsObject.writeTaskRecord.bind(recordsObject)
    : null;
  let recordPathFn = typeof recordsObject.recordPath === 'function'
    ? recordsObject.recordPath.bind(recordsObject)
    : null;
  if (!writeRecordFn || !recordPathFn) {
    const fallbackWriter = createRecordWriter({ stateDir: cfg.stateDir, now: nowFn });
    if (!writeRecordFn) writeRecordFn = fallbackWriter.writeTaskRecord.bind(fallbackWriter);
    if (!recordPathFn) recordPathFn = fallbackWriter.recordPath.bind(fallbackWriter);
  }
  const readRecordFn = typeof recordsObject.readTaskRecord === 'function'
    ? recordsObject.readTaskRecord.bind(recordsObject)
    : readTaskRecord;

  /** @type {Map<string, object>} live job runtimes keyed by jobId */
  const runtimes = new Map();
  // Across all jobs in this dispatcher, the configured active ceiling
  // applies once; separate batches cannot manufacture extra slots.
  let activeSlots = 0;
  const slotWaiters = [];
  let providerBlocked = false;
  function grantSlot() {
    activeSlots += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      activeSlots -= 1;
      const next = slotWaiters.shift();
      if (next) next(grantSlot());
    };
  }
  function acquireSlot() {
    // Preserve synchronous initial running-state transition for wait=false
    // when an active slot is immediately available.
    if (activeSlots < cfg.maxConcurrency) return grantSlot();
    return new Promise((resolve) => slotWaiters.push(resolve));
  }

  function snapshotJob(runtime) {
    runtime.job.updatedAt = toIso(nowFn());
    runtime.job.state = computeJobState(runtime);
    return cloneJob(runtime.job);
  }

  function persist(runtime) {
    const snapshot = snapshotJob(runtime);
    const next = runtime.saveChain.then(() => store.saveJob(snapshot));
    runtime.saveChain = next.then(
      () => {},
      () => {},
    );
    return next;
  }

  async function persistSafe(runtime) {
    try {
      await persist(runtime);
    } catch (error) {
      runtime.lastPersistError = error;
      logWarn(
        logger,
        `failed to persist job ${runtime.job.jobId}: ${describeError(error)}`,
      );
    }
  }

  function generateJobId() {
    let id = makeJobId(nowFn(), randomFn());
    if (!runtimes.has(id)) return id;
    for (let extra = 1; extra <= 4096; extra += 1) {
      const candidate = `${makeJobId(nowFn(), randomFn())}-${extra.toString(36)}`;
      if (!runtimes.has(candidate)) return candidate;
    }
    return `${id}-${Date.now().toString(36)}`;
  }

  function createRuntime(job) {
    return {
      job,
      taskMeta: new Map(),
      controllers: new Map(),
      taskStartRaw: new Map(),
      saveChain: Promise.resolve(),
      cancelRequested: false,
      done: null,
      lastPersistError: null,
    };
  }

  function makeTaskRecord({ taskId, name, cwd, model, reasoningEffort, sandbox, prompt, threadId = null }) {
    return {
      taskId,
      name,
      threadId: threadId ?? null,
      status: 'queued',
      cwd,
      model,
      reasoningEffort,
      sandbox,
      promptChars: prompt.length,
      promptPreview: previewPrompt(prompt),
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      exitCode: null,
      signal: null,
      finalText: '',
      usage: null,
      warnings: [],
      error: null,
      recordPath: '',
    };
  }

  function computeJobState(runtime) {
    const { job, cancelRequested } = runtime;
    const statuses = job.tasks.map((task) => task.status);
    const allTerminal = statuses.length > 0 && statuses.every((status) => TERMINAL_STATUSES.has(status));
    if (allTerminal) {
      if (statuses.includes('cancelled')) return 'cancelled';
      if (statuses.every((status) => status === 'completed')) return 'completed';
      if (statuses.every((status) => status === 'failed' || status === 'timeout')) return 'failed';
      return 'partial';
    }
    if (cancelRequested) return 'cancelled';
    if (statuses.some((status) => status !== 'queued')) return 'running';
    return 'queued';
  }

  function assertSandboxAllowed(sandbox) {
    if (sandbox === DANGEROUS_SANDBOX && cfg.allowDangerousSandbox !== true) {
      throw inputError(
        `sandbox ${DANGEROUS_SANDBOX} is disabled (set allowDangerousSandbox=true to enable it)`,
      );
    }
  }

  function parseWait(value) {
    if (value === undefined) return true;
    if (typeof value !== 'boolean') throw inputError('wait must be a boolean');
    return value;
  }

  function parseConcurrency(value) {
    if (!Number.isInteger(value) || value < 1 || value > cfg.maxConcurrency) {
      throw inputError(`concurrency must be an integer between 1 and configured maxConcurrency ${cfg.maxConcurrency}`);
    }
    return value;
  }

  function parseTimeoutMs(value, label = 'timeoutMs') {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
      throw inputError(`${label} must be a positive number of milliseconds`);
    }
    return value;
  }

  function parseListLimit(value) {
    if (!Number.isInteger(value) || value < 1 || value > MAX_LIST_LIMIT) {
      throw inputError(`limit must be an integer between 1 and ${MAX_LIST_LIMIT}`);
    }
    return value;
  }

  function ensureOptions(value, label) {
    if (value === undefined || value === null) return {};
    if (!isPlainObject(value)) throw inputError(`${label} must be an object`);
    return value;
  }

  function resolveOptionString(value, fallback, label) {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || value.length > MAX_OPTION_CHARS) throw inputError(`${label} must be a string of at most ${MAX_OPTION_CHARS} characters`);
    const trimmed = value.trim();
    return trimmed === '' ? fallback : trimmed;
  }

  function resolveTaskString(value, fallback, label) {
    return resolveOptionString(value, fallback, label);
  }

  function resolveCwdOption(value, fallback, label) {
    const selected = resolveOptionString(value, fallback, label);
    const raw = isNonEmptyString(selected) ? selected : process.cwd();
    return path.resolve(raw);
  }

  async function pathExistsDir(target) {
    try {
      return Boolean(await pathExistsFn(target));
    } catch {
      return false;
    }
  }

  function requireJobId(value) {
    if (typeof value !== 'string' || !JOB_ID_RE.test(value)) {
      throw inputError('jobId must match /^job-[a-z0-9-]{4,64}$/');
    }
    return value;
  }

  function makeSpawnCapture(controller) {
    return (bin, args, spawnOptions) => {
      const child = baseSpawn(bin, args, spawnOptions);
      if (child && typeof child === 'object') {
        controller.child = child;
        if (controller.killRequested) {
          try {
            if (typeof child.kill === 'function') child.kill('SIGTERM');
          } catch {
            /* already gone */
          }
        }
      }
      return child;
    };
  }

  function normalizeRunOutcome(raw, { resumingThreadId, timeoutMs }) {
    const resuming = isNonEmptyString(resumingThreadId);

    if (
      isPlainObject(raw)
      && typeof raw.status === 'string'
      && RUN_STATUSES.has(raw.status)
      && typeof raw.stdout !== 'string'
    ) {
      const status = raw.status;
      return {
        status,
        exitCode: raw.exitCode ?? null,
        signal: raw.signal ?? null,
        threadId: isNonEmptyString(raw.threadId)
          ? raw.threadId
          : (resuming ? resumingThreadId : null),
        finalText: typeof raw.finalText === 'string' ? raw.finalText : '',
        usage: isPlainObject(raw.usage) ? raw.usage : null,
        warnings: Array.isArray(raw.warnings) ? raw.warnings.slice() : [],
        error: status === 'completed'
          ? null
          : (isNonEmptyString(raw.error) ? raw.error : 'Codex run failed'),
        events: Array.isArray(raw.events) ? raw.events : [],
      };
    }

    if (!isPlainObject(raw)) {
      return {
        status: 'failed',
        exitCode: null,
        signal: null,
        threadId: resuming ? resumingThreadId : null,
        finalText: '',
        usage: null,
        warnings: [],
        error: 'Codex run returned no result',
        events: [],
      };
    }

    const stdout = typeof raw.stdout === 'string' ? raw.stdout : '';
    const stderr = typeof raw.stderr === 'string' ? raw.stderr : '';
    const parsed = parseCodexJsonl(stdout);
    const exitCode = raw.exitCode ?? null;
    const signal = raw.signal ?? null;
    const timedOut = raw.timedOut === true;
    const spawnError = isNonEmptyString(raw.spawnError) ? raw.spawnError : null;
    const ok = exitCode === 0 && parsed.completed === true && !timedOut;
    const status = timedOut ? 'timeout' : ok ? 'completed' : 'failed';

    let error = null;
    if (!ok) {
      error = parsed.error ?? null;
      if (error === null && spawnError) error = spawnError;
      if (error === null && timedOut) {
        error = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? `Codex timed out after ${timeoutMs}ms`
          : 'Codex timed out';
      }
      if (error === null) {
        const stderrText = stderr.trim();
        if (stderrText !== '') error = stderrText;
        else if (parsed.turnFailed) error = 'Codex turn failed';
        else if (signal) error = `Codex terminated by signal ${signal}`;
        else if (exitCode !== null && exitCode !== 0) error = `Codex exited with code ${exitCode}`;
        else error = 'Codex did not complete a turn';
      }
    }

    return {
      status,
      exitCode,
      signal,
      threadId: isNonEmptyString(parsed.threadId)
        ? parsed.threadId
        : (resuming ? resumingThreadId : null),
      finalText: typeof parsed.finalText === 'string' ? parsed.finalText : '',
      usage: isPlainObject(parsed.usage) ? parsed.usage : null,
      warnings: Array.isArray(parsed.warnings) ? parsed.warnings.slice() : [],
      error,
      events: Array.isArray(parsed.events) ? parsed.events : [],
    };
  }

  function buildRecordPayload(runtime, task, events) {
    const { job } = runtime;
    return {
      meta: {
        jobId: job.jobId,
        taskId: task.taskId,
        jobKind: job.kind,
        name: task.name,
        cwd: task.cwd,
        model: task.model,
        reasoningEffort: task.reasoningEffort,
        sandbox: task.sandbox,
        promptChars: task.promptChars,
        promptPreview: task.promptPreview,
        startedAt: task.startedAt,
        threadId: task.threadId,
      },
      events: Array.isArray(events) ? events : [],
      result: {
        taskId: task.taskId,
        name: task.name,
        status: task.status,
        threadId: task.threadId,
        exitCode: task.exitCode,
        signal: task.signal,
        startedAt: task.startedAt,
        finishedAt: task.finishedAt,
        durationMs: task.durationMs,
        finalText: task.finalText,
        usage: task.usage,
        warnings: task.warnings.slice(),
        error: task.error,
      },
    };
  }

  async function writeRecordSafe(runtime, task, events) {
    if (typeof writeRecordFn !== 'function') return false;
    try {
      const payload = buildRecordPayload(runtime, task, events);
      const returned = writeRecordFn(runtime.job.jobId, task.taskId, payload);
      const resolved = returned && typeof returned.then === 'function' ? await returned : returned;
      if (typeof resolved === 'string' && resolved !== '') {
        task.recordPath = resolved;
      } else if (typeof recordPathFn === 'function') {
        const computed = recordPathFn(runtime.job.jobId, task.taskId);
        if (typeof computed === 'string') task.recordPath = computed;
      }
      return true;
    } catch (error) {
      logWarn(
        logger,
        `failed to write task record for ${runtime.job.jobId}/${task.taskId}: ${describeError(error)}`,
      );
      return false;
    }
  }

  async function runTask(runtime, task) {
    const { job } = runtime;
    const meta = runtime.taskMeta.get(task.taskId) ?? {
      prompt: '',
      timeoutMs: job.options.timeoutMs,
      threadId: null,
      outputSchemaPath: null,
    };
    const controller = { taskId: task.taskId, child: null, killRequested: false };
    runtime.controllers.set(task.taskId, controller);

    try {
      const startVal = nowFn();
      const startMs = toMs(startVal);
      runtime.taskStartRaw.set(task.taskId, startMs);
      task.status = 'running';
      task.startedAt = toIso(startVal);
      task.error = null;
      await persistSafe(runtime);

      // Cancelled while waiting for persistence or before the process spawned.
      if (controller.killRequested || task.status !== 'running') return;

      let outcome;
      try {
        const resuming = isNonEmptyString(meta.threadId);
        const args = resuming
          ? buildResumeArgs({
            cwd: task.cwd,
            sandbox: task.sandbox,
            model: task.model,
            reasoningEffort: task.reasoningEffort,
            threadId: meta.threadId,
          })
          : buildExecArgs({
            cwd: task.cwd,
            sandbox: task.sandbox,
            model: task.model,
            reasoningEffort: task.reasoningEffort,
            outputSchemaPath: meta.outputSchemaPath ?? undefined,
          });
        let raw;
        try {
          raw = await runCodexFn({
            args,
            stdin: meta.prompt,
            timeoutMs: meta.timeoutMs,
            codexBin: cfg.codexBin,
            spawnImpl: makeSpawnCapture(controller),
          });
        } catch (error) {
          const code = error instanceof CodexFleetError ? error.code : null;
          raw = null;
          outcome = {
            status: code === ErrorCodes.TIMEOUT ? 'timeout' : 'failed',
            exitCode: null,
            signal: null,
            threadId: resuming ? meta.threadId : null,
            finalText: '',
            usage: null,
            warnings: [],
            error: describeError(error),
            events: [],
          };
        }
        if (raw !== null || outcome === undefined) {
          outcome = normalizeRunOutcome(raw, {
            resumingThreadId: resuming ? meta.threadId : null,
            timeoutMs: meta.timeoutMs,
          });
        }
      } catch (error) {
        outcome = {
          status: 'failed',
          exitCode: null,
          signal: null,
          threadId: meta.threadId ?? null,
          finalText: '',
          usage: null,
          warnings: [],
          error: describeError(error),
          events: [],
        };
      } finally {
        // outcome is always assigned above; keep the structure total.
      }

      // cancel() already finalized this task; do not overwrite its state.
      if (controller.killRequested || task.status === 'cancelled') return;

      const endVal = nowFn();
      const endMs = toMs(endVal);
      task.status = outcome.status;
      task.threadId = outcome.threadId ?? (isNonEmptyString(meta.threadId) ? meta.threadId : null);
      task.exitCode = outcome.exitCode ?? null;
      task.signal = outcome.signal ?? null;
      task.finalText = outcome.finalText ?? '';
      task.usage = outcome.usage ?? null;
      task.warnings = Array.isArray(outcome.warnings) ? outcome.warnings.slice() : [];
      task.error = outcome.status === 'completed'
        ? null
        : (outcome.error ?? 'Codex run failed');
      task.finishedAt = toIso(endVal);
      const elapsed = endMs - startMs;
      task.durationMs = Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;

      if (outcome.status !== 'completed' && providerLimited(outcome.error)) providerBlocked = true;
      const recordSaved = await writeRecordSafe(runtime, task, outcome.events ?? []);
      if (job.tasks.length > LARGE_BATCH_THRESHOLD) {
        if (!recordSaved) {
          task.status = 'failed';
          task.error = 'task record persistence failed; full result not retained';
        }
        compactLargeResult(task);
      }
      await persistSafe(runtime);
    } finally {
      runtime.controllers.delete(task.taskId);
      runtime.taskMeta.delete(task.taskId);
    }
  }

  async function runPool(runtime) {
    const { job } = runtime;
    const total = job.tasks.length;
    const concurrency = job.options.concurrency;
    let nextIndex = 0;

    const worker = async () => {
      for (;;) {
        if (runtime.cancelRequested) return;
        const index = nextIndex;
        nextIndex += 1;
        if (index >= total) return;
        const task = job.tasks[index];
        if (task.status !== 'queued') continue;
        const slot = acquireSlot();
        const release = typeof slot === "function" ? slot : await slot;
        try {
          if (runtime.cancelRequested || task.status !== 'queued') continue;
          if (providerBlocked) {
            task.status = 'cancelled';
            task.error = 'provider quota/rate limit; task not dispatched';
            task.finishedAt = toIso(nowFn());
            runtime.taskMeta.delete(task.taskId);
            await writeRecordSafe(runtime, task, []);
            await persistSafe(runtime);
            continue;
          }
          await runTask(runtime, task);
        } catch (error) {
          if (task.status !== 'cancelled' && !TERMINAL_STATUSES.has(task.status)) {
            const failure = error instanceof CodexFleetError
              ? error
              : new CodexFleetError(ErrorCodes.CODEX, describeError(error));
            const iso = toIso(nowFn());
            task.status = failure.code === ErrorCodes.TIMEOUT ? 'timeout' : 'failed';
            task.error = failure.message;
            if (!task.startedAt) task.startedAt = iso;
            task.finishedAt = iso;
            task.durationMs = task.durationMs ?? 0;
            await writeRecordSafe(runtime, task, []);
            await persistSafe(runtime);
          }
        } finally { release(); }
      }
    };

    const workerCount = Math.min(concurrency, total);
    const workers = [];
    for (let i = 0; i < workerCount; i += 1) workers.push(worker());
    await Promise.all(workers);
    await persistSafe(runtime);
  }

  async function launch(runtime, wait) {
    await persist(runtime); // initial queued snapshot; failures propagate
    runtimes.set(runtime.job.jobId, runtime);
    runtime.done = runPool(runtime).catch((error) => {
      logError(
        logger,
        `job ${runtime.job.jobId} background loop failed: ${describeError(error)}`,
      );
    });
    if (!wait) return cloneJob(runtime.job);
    await runtime.done;
    return cloneJob(runtime.job);
  }

  async function dispatch(rawOptions) {
    const opts = ensureOptions(rawOptions, 'dispatch options');
    if (providerBlocked) throw new CodexFleetError(ErrorCodes.CODEX, 'provider quota/rate limit; dispatcher requires explicit review');
    const rawTasks = opts.tasks;
    if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
      throw inputError('tasks must be a non-empty array');
    }
    if (rawTasks.length > Math.min(MAX_TASKS_PER_DISPATCH, cfg.maxTasksPerDispatch)) {
      throw inputError(`tasks must contain at most ${cfg.maxTasksPerDispatch} items`);
    }
    assertBatchInputBytes(rawTasks);
    const wait = parseWait(opts.wait);
    const concurrency = opts.concurrency === undefined
      ? cfg.maxConcurrency
      : parseConcurrency(opts.concurrency);
    const optSandbox = resolveOptionString(opts.sandbox, cfg.defaultSandbox, 'sandbox');
    if (!SANDBOX_MODES.includes(optSandbox)) {
      throw inputError(`sandbox must be one of: ${SANDBOX_MODES.join(', ')}`);
    }
    assertSandboxAllowed(optSandbox);
    const optModel = resolveOptionString(opts.model, cfg.defaultModel, 'model');
    const optEffort = resolveOptionString(
      opts.reasoningEffort,
      cfg.defaultReasoningEffort,
      'reasoningEffort',
    );
    const optTimeout = opts.timeoutMs === undefined
      ? cfg.defaultTimeoutMs
      : parseTimeoutMs(opts.timeoutMs, 'timeoutMs');
    const baseCwd = resolveCwdOption(opts.cwd, cfg.defaultCwd, 'cwd');
    if (!(await pathExistsDir(baseCwd))) {
      throw inputError(`cwd does not exist or is not a directory: ${baseCwd}`);
    }

    const planned = [];
    for (let index = 0; index < rawTasks.length; index += 1) {
      const raw = rawTasks[index];
      const label = `tasks[${index}]`;
      if (!isPlainObject(raw)) throw inputError(`${label} must be an object`);
      if (Object.hasOwn(raw, "taskId")) throw inputError(`${label}.taskId is assigned by dispatcher; caller IDs not accepted`);
      const prompt = raw.prompt;
      if (typeof prompt !== 'string' || prompt.trim() === '') {
        throw inputError(`${label}.prompt must be a non-empty string`);
      }
      if (prompt.length > MAX_PROMPT_CHARS) {
        throw inputError(`${label}.prompt must be at most ${MAX_PROMPT_CHARS} characters`);
      }
      if (raw.name !== undefined && (typeof raw.name !== 'string' || raw.name.length > MAX_OPTION_CHARS)) {
        throw inputError(`${label}.name must be a string`);
      }
      const name = isNonEmptyString(raw.name) ? raw.name.trim() : `task-${index + 1}`;

      const sandbox = resolveTaskString(raw.sandbox, optSandbox, `${label}.sandbox`);
      if (!SANDBOX_MODES.includes(sandbox)) {
        throw inputError(`${label}.sandbox must be one of: ${SANDBOX_MODES.join(', ')}`);
      }
      assertSandboxAllowed(sandbox);
      const model = resolveTaskString(raw.model, optModel, `${label}.model`);
      const reasoningEffort = resolveTaskString(
        raw.reasoningEffort,
        optEffort,
        `${label}.reasoningEffort`,
      );
      const timeoutMs = raw.timeoutMs === undefined
        ? optTimeout
        : parseTimeoutMs(raw.timeoutMs, `${label}.timeoutMs`);
      const cwd = raw.cwd === undefined
        ? baseCwd
        : resolveCwdOption(raw.cwd, baseCwd, `${label}.cwd`);
      if (!(await pathExistsDir(cwd))) {
        throw inputError(`${label}.cwd does not exist or is not a directory: ${cwd}`);
      }
      let outputSchemaPath = null;
      if (raw.outputSchemaPath !== undefined) {
        if (typeof raw.outputSchemaPath !== 'string' || raw.outputSchemaPath.trim() === '' || raw.outputSchemaPath.length > MAX_OPTION_CHARS) {
          throw inputError(`${label}.outputSchemaPath must be a non-empty string`);
        }
        outputSchemaPath = raw.outputSchemaPath.trim();
      }
      planned.push({
        prompt,
        name,
        cwd,
        model,
        reasoningEffort,
        sandbox,
        timeoutMs,
        outputSchemaPath,
      });
    }

    const jobId = generateJobId();
    const createdVal = nowFn();
    const createdAt = toIso(createdVal);
    const tasks = planned.map((item, index) => makeTaskRecord({
      taskId: `t${index + 1}`,
      name: item.name,
      cwd: item.cwd,
      model: item.model,
      reasoningEffort: item.reasoningEffort,
      sandbox: item.sandbox,
      prompt: item.prompt,
      threadId: null,
    }));
    const job = {
      jobId,
      kind: 'dispatch',
      createdAt,
      updatedAt: createdAt,
      state: 'queued',
      cwd: baseCwd,
      options: {
        concurrency,
        timeoutMs: optTimeout,
        sandbox: optSandbox,
        model: optModel,
        reasoningEffort: optEffort,
      },
      tasks,
    };
    if (Buffer.byteLength(JSON.stringify(job), "utf8") > MAX_INITIAL_STATE_BYTES) throw inputError("initial batch state exceeds 2 MiB");
    const runtime = createRuntime(job);
    planned.forEach((item, index) => {
      runtime.taskMeta.set(`t${index + 1}`, {
        prompt: item.prompt,
        timeoutMs: item.timeoutMs,
        threadId: null,
        outputSchemaPath: item.outputSchemaPath,
      });
    });
    return launch(runtime, wait);
  }

  async function message(rawOptions) {
    const opts = ensureOptions(rawOptions, 'message options');
    if (providerBlocked) throw new CodexFleetError(ErrorCodes.CODEX, 'provider quota/rate limit; dispatcher requires explicit review');
    if (typeof opts.threadId !== 'string' || opts.threadId.trim() === '') {
      throw inputError('threadId must be a non-empty string');
    }
    const threadId = opts.threadId.trim();
    const prompt = opts.prompt;
    if (typeof prompt !== 'string' || prompt.trim() === '') {
      throw inputError('prompt must be a non-empty string');
    }
    if (prompt.length > MAX_PROMPT_CHARS) {
      throw inputError(`prompt must be at most ${MAX_PROMPT_CHARS} characters`);
    }
    const wait = parseWait(opts.wait);
    const sandbox = resolveOptionString(opts.sandbox, cfg.defaultSandbox, 'sandbox');
    if (!SANDBOX_MODES.includes(sandbox)) {
      throw inputError(`sandbox must be one of: ${SANDBOX_MODES.join(', ')}`);
    }
    assertSandboxAllowed(sandbox);
    const model = resolveOptionString(opts.model, cfg.defaultModel, 'model');
    const reasoningEffort = resolveOptionString(
      opts.reasoningEffort,
      cfg.defaultReasoningEffort,
      'reasoningEffort',
    );
    const timeoutMs = opts.timeoutMs === undefined
      ? cfg.defaultTimeoutMs
      : parseTimeoutMs(opts.timeoutMs, 'timeoutMs');
    const cwd = resolveCwdOption(opts.cwd, cfg.defaultCwd, 'cwd');
    if (!(await pathExistsDir(cwd))) {
      throw inputError(`cwd does not exist or is not a directory: ${cwd}`);
    }

    const jobId = generateJobId();
    const createdVal = nowFn();
    const createdAt = toIso(createdVal);
    const task = makeTaskRecord({
      taskId: 't1',
      name: 'message',
      cwd,
      model,
      reasoningEffort,
      sandbox,
      prompt,
      threadId,
    });
    const job = {
      jobId,
      kind: 'message',
      createdAt,
      updatedAt: createdAt,
      state: 'queued',
      cwd,
      options: {
        concurrency: 1,
        timeoutMs,
        sandbox,
        model,
        reasoningEffort,
      },
      tasks: [task],
    };
    const runtime = createRuntime(job);
    runtime.taskMeta.set('t1', {
      prompt,
      timeoutMs,
      threadId,
      outputSchemaPath: null,
    });
    return launch(runtime, wait);
  }

  async function status(rawOptions) {
    const opts = ensureOptions(rawOptions, 'status options');
    const jobId = requireJobId(opts.jobId);
    const runtime = runtimes.get(jobId);
    if (runtime) return cloneJob(runtime.job);
    const job = await store.loadJob(jobId);
    return cloneJob(job);
  }

  async function read(rawOptions) {
    const opts = ensureOptions(rawOptions, 'read options');
    if (typeof opts.jobId !== 'string' || opts.jobId.trim() === '') {
      throw inputError('jobId must be a non-empty string');
    }
    const taskId = opts.taskId === undefined ? 't1' : opts.taskId;
    if (typeof taskId !== 'string' || taskId.trim() === '') {
      throw inputError('taskId must be a non-empty string');
    }
    const view = opts.view === undefined ? 'summary' : opts.view;
    const result = await readRecordFn({
      stateDir: cfg.stateDir,
      jobId: opts.jobId,
      taskId,
      view,
      start: opts.start,
      end: opts.end,
    });
    return result;
  }

  async function list(rawOptions) {
    const opts = ensureOptions(rawOptions, 'list options');
    const limit = opts.limit === undefined ? DEFAULT_LIST_LIMIT : parseListLimit(opts.limit);
    await Promise.allSettled(
      Array.from(runtimes.values()).map((runtime) => runtime.saveChain),
    );
    const result = await store.listJobs({ limit });
    const items = Array.isArray(result)
      ? result
      : (Array.isArray(result?.jobs) ? result.jobs : []);
    const jobs = items.map((item) => (
      isPlainObject(item) && Array.isArray(item.tasks) ? summarizeJob(item) : item
    ));
    return { jobs };
  }

  async function cancel(rawOptions) {
    const opts = ensureOptions(rawOptions, 'cancel options');
    const jobId = requireJobId(opts.jobId);
    const runtime = runtimes.get(jobId);
    if (!runtime) {
      const job = await store.loadJob(jobId);
      return { jobId, state: job.state, cancelledTaskIds: [] };
    }

    const { job } = runtime;
    const active = job.tasks.filter(
      (task) => task.status === 'queued' || task.status === 'running',
    );
    if (active.length === 0) {
      job.state = computeJobState(runtime);
      return { jobId, state: job.state, cancelledTaskIds: [] };
    }

    runtime.cancelRequested = true;
    const nowVal = nowFn();
    const iso = toIso(nowVal);
    const nowMs = toMs(nowVal);
    const cancelledTaskIds = [];

    for (const task of job.tasks) {
      if (task.status === 'queued') {
        runtime.taskMeta.delete(task.taskId);
        task.status = 'cancelled';
        task.error = 'cancelled';
        task.finishedAt = iso;
        task.durationMs = null;
        task.exitCode = null;
        task.signal = null;
        cancelledTaskIds.push(task.taskId);
      } else if (task.status === 'running') {
        const controller = runtime.controllers.get(task.taskId);
        if (controller) {
          controller.killRequested = true;
          if (controller.child && typeof controller.child.kill === 'function') {
            try {
              controller.child.kill('SIGTERM');
            } catch {
              /* already gone */
            }
          }
        }
        const startRaw = runtime.taskStartRaw.get(task.taskId);
        task.status = 'cancelled';
        task.error = 'cancelled';
        task.finishedAt = iso;
        if (typeof startRaw === 'number') {
          const elapsed = nowMs - startRaw;
          task.durationMs = Number.isFinite(elapsed) ? Math.max(0, elapsed) : null;
        }
        task.exitCode = null;
        task.signal = null;
        cancelledTaskIds.push(task.taskId);
      }
    }

    for (const taskId of cancelledTaskIds) {
      const task = job.tasks.find((item) => item.taskId === taskId);
      if (task) await writeRecordSafe(runtime, task, []);
    }
    await persistSafe(runtime);
    return { jobId, state: job.state, cancelledTaskIds };
  }

  return { dispatch, status, message, read, list, cancel };
}

export default { createDispatcher };
