/**
 * Persistent job store for dsh-codex-fleet.
 *
 * Layout: <stateDir>/jobs/<jobId>.json (one JSON document per job).
 * - Writes are atomic: serialize, write a randomly named temp file in the same
 *   directory (mode 0o600), then rename over the final path.
 * - Directories are created with mode 0o700 (recursive) and chmod'd best-effort.
 * - Job ids are validated against /^job-[a-z0-9-]{4,64}$/ and cannot escape the
 *   jobs directory.
 * - Single serialized job documents larger than 8 MiB are rejected with STATE.
 * - All filesystem access goes through the injectable fsImpl (node:fs default).
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { CodexFleetError, ErrorCodes } from './errors.mjs';
import { MAX_TASKS_PER_DISPATCH } from './config.mjs';

export const JOB_ID_RE = /^job-[a-z0-9-]{4,64}$/;
export const JOB_STATES = Object.freeze([
  'queued',
  'running',
  'completed',
  'partial',
  'failed',
  'cancelled',
]);
export const MAX_JOB_BYTES = 8 * 1024 * 1024;
export const DEFAULT_LIST_LIMIT = 50;
export const MAX_LIST_LIMIT = 200;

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

function assertJobId(jobId) {
  if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId)) {
    throw fail(ErrorCodes.INPUT, `invalid jobId ${describeValue(jobId)}: must match ${JOB_ID_RE}`);
  }
}

/**
 * Validate the minimal persisted Job shape. Throws CodexFleetError with the
 * supplied code (INPUT when saving caller input, STATE when reading disk).
 */
function validateJobShape(job, code, expectedJobId) {
  if (job === null || typeof job !== 'object' || Array.isArray(job)) {
    throw fail(code, 'job must be a JSON object');
  }
  if (typeof job.jobId !== 'string' || !JOB_ID_RE.test(job.jobId)) {
    throw fail(code, `job.jobId ${describeValue(job.jobId)} does not match ${JOB_ID_RE}`);
  }
  if (expectedJobId !== undefined && job.jobId !== expectedJobId) {
    throw fail(code, `job.jobId mismatch: expected ${expectedJobId}, found ${job.jobId}`);
  }
  if (!Array.isArray(job.tasks)) {
    throw fail(code, 'job.tasks must be an array');
  }
  if (job.tasks.length < 1 || job.tasks.length > MAX_TASKS_PER_DISPATCH) {
    throw fail(code, 'job.tasks count outside 1..500');
  }
  const ids = new Set();
  for (const task of job.tasks) {
    if (!task || typeof task.taskId !== 'string' || !/^[a-z0-9-]{1,128}$/.test(task.taskId) || ids.has(task.taskId)) {
      throw fail(code, 'job.tasks contains invalid or duplicate taskId');
    }
    ids.add(task.taskId);
  }
  if (typeof job.state !== 'string' || !JOB_STATES.includes(job.state)) {
    throw fail(code, `job.state must be one of: ${JOB_STATES.join(', ')}`);
  }
}

/**
 * Compact projection of a Job for list output (no prompts, finalText, records).
 */
export function summarizeJob(job) {
  const taskStatusCounts = {};
  const tasks = job.tasks.map((task) => {
    const status = task && typeof task.status === 'string' ? task.status : 'unknown';
    taskStatusCounts[status] = (taskStatusCounts[status] ?? 0) + 1;
    return {
      taskId: task && task.taskId !== undefined ? task.taskId : null,
      name: task && task.name !== undefined ? task.name : null,
      status: task && task.status !== undefined ? task.status : null,
      threadId: task && task.threadId !== undefined ? task.threadId : null,
      error: task && task.error !== undefined ? task.error : null,
    };
  });
  return {
    jobId: job.jobId,
    kind: typeof job.kind === 'string' ? job.kind : null,
    createdAt: typeof job.createdAt === 'string' ? job.createdAt : null,
    updatedAt: typeof job.updatedAt === 'string' ? job.updatedAt : null,
    state: job.state,
    cwd: typeof job.cwd === 'string' ? job.cwd : null,
    options:
      job.options !== null && typeof job.options === 'object' && !Array.isArray(job.options)
        ? { ...job.options }
        : null,
    taskCount: job.tasks.length,
    taskStatusCounts,
    tasks,
  };
}

function compareJobsByCreatedAtDesc(a, b) {
  const ca = typeof a.createdAt === 'string' ? a.createdAt : '';
  const cb = typeof b.createdAt === 'string' ? b.createdAt : '';
  if (ca !== cb) return ca < cb ? 1 : -1;
  const ua = typeof a.updatedAt === 'string' ? a.updatedAt : '';
  const ub = typeof b.updatedAt === 'string' ? b.updatedAt : '';
  if (ua !== ub) return ua < ub ? 1 : -1;
  if (a.jobId === b.jobId) return 0;
  return a.jobId < b.jobId ? -1 : 1;
}

export function createJobStore(options = {}) {
  const { stateDir, now = () => Date.now(), fsImpl = fs, logger = console } = options ?? {};

  if (typeof stateDir !== 'string' || stateDir.trim() === '') {
    throw fail(ErrorCodes.INPUT, 'stateDir must be a non-empty string');
  }
  if (typeof now !== 'function') {
    throw fail(ErrorCodes.INPUT, 'now must be a function');
  }
  const fsp = fsImpl?.promises ?? fsImpl;
  for (const method of ['mkdir', 'writeFile', 'rename', 'readFile', 'readdir']) {
    if (typeof fsp?.[method] !== 'function') {
      throw fail(ErrorCodes.INPUT, `fsImpl must provide a ${method} function (via fsImpl.promises or directly)`);
    }
  }

  const stateRoot = path.resolve(stateDir);
  const jobsDir = path.resolve(stateRoot, 'jobs');

  function isoNow() {
    try {
      const value = now();
      const date = value instanceof Date ? value : new Date(value);
      if (!Number.isNaN(date.getTime())) return date.toISOString();
    } catch {
      // fall through to wall clock below
    }
    return new Date().toISOString();
  }

  function jobFilePath(jobId) {
    assertJobId(jobId);
    const fileName = `${jobId}.json`;
    const filePath = path.resolve(jobsDir, fileName);
    const relative = path.relative(jobsDir, filePath);
    if (relative !== fileName || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw fail(ErrorCodes.INPUT, `jobId escapes the jobs directory: ${describeValue(jobId)}`);
    }
    return filePath;
  }

  async function ensureDir() {
    try {
      await fsp.mkdir(jobsDir, { recursive: true, mode: 0o700 });
    } catch (err) {
      throw fail(
        ErrorCodes.STATE,
        `failed to create jobs directory: ${singleLine(err?.message ?? err)}`,
        { cause: err },
      );
    }
    // Best effort: tighten permissions on the jobs directory even when it
    // already existed (chmod can fail on filesystems that do not support it).
    if (typeof fsp.chmod === 'function') {
      try {
        await fsp.chmod(jobsDir, 0o700);
      } catch {
        // ignore
      }
    }
    return jobsDir;
  }

  async function cleanupTemp(tmpPath) {
    if (typeof fsp.unlink !== 'function') return;
    try {
      await fsp.unlink(tmpPath);
    } catch {
      // ignore ENOENT and cleanup failures
    }
  }

  async function saveJob(job) {
    validateJobShape(job, ErrorCodes.INPUT);
    const stored = { ...job };
    if (typeof stored.updatedAt !== 'string' || stored.updatedAt === '') {
      stored.updatedAt = isoNow();
    }

    let json;
    try {
      json = JSON.stringify(stored);
    } catch (err) {
      throw fail(ErrorCodes.STATE, `failed to serialize job ${stored.jobId}: ${singleLine(err?.message ?? err)}`, {
        cause: err,
      });
    }
    if (typeof json !== 'string') {
      throw fail(ErrorCodes.STATE, `failed to serialize job ${stored.jobId}: not JSON-serializable`);
    }
    const bytes = Buffer.byteLength(json, 'utf8');
    if (bytes > MAX_JOB_BYTES) {
      throw fail(
        ErrorCodes.STATE,
        `job ${stored.jobId} is too large (${bytes} bytes > ${MAX_JOB_BYTES} bytes)`,
      );
    }

    await ensureDir();
    const finalPath = jobFilePath(stored.jobId);
    const tmpPath = path.join(
      jobsDir,
      `.${stored.jobId}.${randomBytes(8).toString('hex')}.tmp`,
    );

    try {
      await fsp.writeFile(tmpPath, json, { encoding: 'utf8', mode: 0o600 });
      if (typeof fsp.chmod === 'function') {
        try {
          await fsp.chmod(tmpPath, 0o600);
        } catch {
          // ignore best-effort chmod; writeFile mode already requested 0o600
        }
      }
      await fsp.rename(tmpPath, finalPath);
    } catch (err) {
      await cleanupTemp(tmpPath);
      if (err instanceof CodexFleetError) throw err;
      throw fail(
        ErrorCodes.STATE,
        `failed to save job ${stored.jobId}: ${singleLine(err?.message ?? err)}`,
        { cause: err },
      );
    }
    return stored;
  }

  async function loadJob(jobId) {
    const filePath = jobFilePath(jobId);
    let raw;
    try {
      raw = await fsp.readFile(filePath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT') {
        throw fail(ErrorCodes.NOT_FOUND, `job not found: ${jobId}`);
      }
      throw fail(
        ErrorCodes.STATE,
        `failed to read job ${jobId}: ${singleLine(err?.message ?? err)}`,
        { cause: err },
      );
    }
    if (Buffer.byteLength(raw, 'utf8') > MAX_JOB_BYTES) throw fail(ErrorCodes.STATE, 'job file exceeds 8 MiB');
    let parsed;
    try {
      parsed = JSON.parse(typeof raw === 'string' ? raw : String(raw));
    } catch (err) {
      throw fail(ErrorCodes.STATE, `job ${jobId} contains invalid JSON: ${singleLine(err?.message ?? err)}`, {
        cause: err,
      });
    }
    try {
      validateJobShape(parsed, ErrorCodes.STATE, jobId);
    } catch (err) {
      if (err instanceof CodexFleetError) {
        throw fail(ErrorCodes.STATE, `job ${jobId} has invalid shape: ${err.message}`, {
          cause: err,
        });
      }
      throw err;
    }
    return parsed;
  }

  function logSkipped(name, err) {
    const detail = err instanceof Error ? err.message : String(err);
    const line = `[codex-fleet] skipped job file ${name} at ${isoNow()}: ${singleLine(detail)}`;
    try {
      logger?.warn?.(line);
    } catch {
      // logging must never break listing
    }
  }

  async function listJobs(listOptions = {}) {
    const limit = listOptions?.limit ?? DEFAULT_LIST_LIMIT;
    if (
      typeof limit !== 'number' ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > MAX_LIST_LIMIT
    ) {
      throw fail(ErrorCodes.INPUT, `limit must be an integer between 1 and ${MAX_LIST_LIMIT}`);
    }

    let entries;
    try {
      entries = await fsp.readdir(jobsDir);
    } catch (err) {
      if (err?.code === 'ENOENT') return [];
      throw fail(
        ErrorCodes.STATE,
        `failed to list jobs directory: ${singleLine(err?.message ?? err)}`,
        { cause: err },
      );
    }

    const names = [];
    for (const entry of entries) {
      const name = typeof entry === 'string' ? entry : entry?.name;
      if (typeof name !== 'string') continue;
      if (!name.endsWith('.json') || name.startsWith('.')) continue;
      names.push(name);
    }
    names.sort();

    const loaded = [];
    for (const name of names) {
      const jobId = name.slice(0, -'.json'.length);
      try {
        const job = await loadJob(jobId);
        loaded.push(job);
      } catch (err) {
        logSkipped(name, err);
      }
    }

    loaded.sort(compareJobsByCreatedAtDesc);
    return loaded.slice(0, limit).map((job) => summarizeJob(job));
  }

  return { ensureDir, saveJob, loadJob, listJobs, jobFilePath };
}

export default createJobStore;
