/**
 * Codex CLI adapter for dsh-codex-fleet.
 *
 * Wraps the non-interactive Codex 0.174 JSONL mode:
 *   - argument construction for fresh exec runs and resumed threads,
 *   - tolerant JSONL stream parsing (warnings never fail a run),
 *   - process supervision with timeout -> SIGTERM -> SIGKILL,
 *   - a one-call task executor returning the normalized task result.
 *
 * ESM, zero external dependencies. Spawning and the clock are injectable so
 * tests never launch codex.
 */
import { spawn } from 'node:child_process';
import { CodexFleetError, ErrorCodes } from './errors.mjs';

/** Sandbox modes accepted by `codex -s`. */
export const SANDBOX_MODES = Object.freeze([
  'read-only',
  'workspace-write',
  'dangerously-bypass-approvals-and-sandbox',
]);

const DEFAULT_CODEX_BIN = 'codex';
const STDERR_TAIL_CHARS = 2000;
/** Delay between SIGTERM and SIGKILL after a timeout. */
const KILL_GRACE_MS = 250;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim() !== '';
}

function assertSandbox(sandbox) {
  if (!SANDBOX_MODES.includes(sandbox)) {
    throw new CodexFleetError(
      ErrorCodes.INPUT,
      `Invalid sandbox mode: ${JSON.stringify(sandbox)}. Expected one of: ${SANDBOX_MODES.join(', ')}`,
    );
  }
}

function assertCwd(cwd) {
  if (!isNonEmptyString(cwd)) {
    throw new CodexFleetError(ErrorCodes.INPUT, 'cwd must be a non-empty string');
  }
}

function buildPrefix({ cwd, sandbox, model, reasoningEffort }) {
  assertCwd(cwd);
  assertSandbox(sandbox);
  const args = ['-C', cwd, '-s', sandbox];
  if (isNonEmptyString(model)) args.push('-m', model.trim());
  if (isNonEmptyString(reasoningEffort)) {
    // Codex parses -c values as TOML; quoting keeps the effort a string.
    args.push('-c', `model_reasoning_effort="${reasoningEffort.trim()}"`);
  }
  return args;
}

/**
 * Build argv for a fresh non-interactive run:
 * codex -C <cwd> -s <sandbox> [-m model] [-c model_reasoning_effort="<effort>"]
 *       exec --json --skip-git-repo-check [--output-schema <path>] -
 * The prompt is fed through stdin (trailing '-').
 */
export function buildExecArgs({ cwd, sandbox, model, reasoningEffort, outputSchemaPath } = {}) {
  const args = buildPrefix({ cwd, sandbox, model, reasoningEffort });
  args.push('exec', '--json', '--skip-git-repo-check');
  if (isNonEmptyString(outputSchemaPath)) args.push('--output-schema', outputSchemaPath);
  args.push('-');
  return args;
}

/**
 * Build argv for a follow-up message on an existing thread:
 * codex -C <cwd> -s <sandbox> [-m model] [-c model_reasoning_effort="<effort>"]
 *       exec resume <threadId> --json --skip-git-repo-check -
 */
export function buildResumeArgs({ cwd, sandbox, model, reasoningEffort, threadId } = {}) {
  if (!isNonEmptyString(threadId)) {
    throw new CodexFleetError(ErrorCodes.INPUT, 'threadId must be a non-empty string');
  }
  const args = buildPrefix({ cwd, sandbox, model, reasoningEffort });
  args.push('exec', 'resume', threadId.trim(), '--json', '--skip-git-repo-check', '-');
  return args;
}

function toNonNegativeInt(value) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n);
}

/**
 * Normalize raw codex turn usage. input_tokens includes cache reads/writes,
 * so the uncached input is reported as:
 *   inputTokens = max(0, input_tokens - cached_input_tokens - cache_write_input_tokens)
 */
function normalizeUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const input = toNonNegativeInt(raw.input_tokens);
  const cached = toNonNegativeInt(raw.cached_input_tokens);
  const cacheWrite = toNonNegativeInt(raw.cache_write_input_tokens);
  const output = toNonNegativeInt(raw.output_tokens);
  const reasoningOutput = toNonNegativeInt(raw.reasoning_output_tokens);
  return {
    inputTokens: Math.max(0, input - cached - cacheWrite),
    cachedInputTokens: cached,
    cacheWriteInputTokens: cacheWrite,
    outputTokens: output,
    reasoningOutputTokens: reasoningOutput,
  };
}

function extractErrorMessage(source) {
  if (source === null || source === undefined) return null;
  if (typeof source === 'string') return source.trim() !== '' ? source : null;
  if (typeof source !== 'object') return null;
  if (typeof source.message === 'string' && source.message.trim() !== '') return source.message;
  if (typeof source.error === 'string' && source.error.trim() !== '') return source.error;
  if (source.error && typeof source.error === 'object') {
    const nested = extractErrorMessage(source.error);
    if (nested !== null) return nested;
  }
  if (typeof source.error_message === 'string' && source.error_message.trim() !== '') {
    return source.error_message;
  }
  return null;
}

function extractItemErrorMessage(item) {
  if (typeof item.message === 'string' && item.message.trim() !== '') return item.message;
  if (typeof item.text === 'string' && item.text.trim() !== '') return item.text;
  try {
    return JSON.stringify(item);
  } catch {
    return String(item);
  }
}

/**
 * Parse codex JSONL stdout.
 * Non-JSON lines are ignored. item.type==="error" entries become warnings and
 * never mark the turn as failed. completed is true only when turn.completed was
 * observed (and no turn.failed followed).
 *
 * @returns {{events: object[], threadId: string|null, finalText: string,
 *   usage: object|null, warnings: string[], error: string|null,
 *   turnFailed: boolean, completed: boolean}}
 */
export function parseCodexJsonl(stdout) {
  const text = typeof stdout === 'string'
    ? stdout
    : Buffer.isBuffer(stdout)
      ? stdout.toString('utf8')
      : stdout === null || stdout === undefined
        ? ''
        : String(stdout);
  const events = [];
  let threadId = null;
  let finalText = '';
  let usage = null;
  const warnings = [];
  let error = null;
  let turnFailed = false;
  let sawTurnCompleted = false;

  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue; // tolerate stray non-JSON lines
    }
    if (!event || typeof event !== 'object' || Array.isArray(event)) continue;
    events.push(event);

    switch (event.type) {
      case 'thread.started':
        if (threadId === null && isNonEmptyString(event.thread_id)) threadId = event.thread_id;
        break;
      case 'item.completed': {
        const item = event.item;
        if (item && typeof item === 'object') {
          if (item.type === 'error') {
            warnings.push(extractItemErrorMessage(item));
          } else if (item.type === 'agent_message') {
            finalText = typeof item.text === 'string' ? item.text : '';
          }
        }
        break;
      }
      case 'turn.completed':
        sawTurnCompleted = true;
        if (event.usage && typeof event.usage === 'object') {
          usage = normalizeUsage(event.usage);
        }
        break;
      case 'turn.failed': {
        turnFailed = true;
        const message = extractErrorMessage(event.error) ?? extractErrorMessage(event.message);
        if (message !== null) error = message;
        break;
      }
      case 'error': {
        const message = extractErrorMessage(event);
        if (message !== null) error = message;
        break;
      }
      default:
        // Tolerate error items carried by other (non item.started) events.
        if (
          event.type !== 'item.started'
          && event.item
          && typeof event.item === 'object'
          && event.item.type === 'error'
        ) {
          warnings.push(extractItemErrorMessage(event.item));
        }
        break;
    }
  }

  return {
    events,
    threadId,
    finalText,
    usage,
    warnings,
    error,
    turnFailed,
    completed: sawTurnCompleted && !turnFailed,
  };
}

function spawnErrorText(err) {
  if (err === null || err === undefined) return 'spawn failed';
  if (typeof err === 'string') return err;
  if (typeof err.message === 'string' && err.message !== '') return err.message;
  if (typeof err.code === 'string' && err.code !== '') return err.code;
  try {
    return String(err);
  } catch {
    return 'spawn failed';
  }
}

function streamChunkText(chunk) {
  if (typeof chunk === 'string') return chunk;
  if (Buffer.isBuffer(chunk)) return chunk.toString('utf8');
  if (chunk instanceof Uint8Array) return Buffer.from(chunk).toString('utf8');
  return String(chunk);
}

/**
 * Spawn codex once and collect its output.
 *
 * @param {object} options
 * @param {string[]} options.args argv passed after the binary
 * @param {string|Buffer} [options.stdin] prompt written to stdin (stdin is always ended)
 * @param {number} [options.timeoutMs] timeout; SIGTERM at expiry, SIGKILL after a short grace
 * @param {string} [options.codexBin='codex']
 * @param {Function} [options.spawnImpl] injectable spawn(bin, args, options)
 * @param {string} [options.cwd] child process cwd (optional; -C already carries the task dir)
 * @param {object} [options.env] child process env (optional)
 * @param {number} [options.maxStdoutBytes] cap on retained stdout characters
 * @returns {Promise<{exitCode: number|null, signal: string|null, stdout: string,
 *   stderr: string, timedOut: boolean, spawnError: string|null}>}
 */
export function runCodex({
  args,
  stdin,
  timeoutMs,
  codexBin = DEFAULT_CODEX_BIN,
  spawnImpl = spawn,
  cwd,
  env,
  maxStdoutBytes,
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let exited = false;
    let exitInfo = null; // { code, signal } from the 'exit' event
    let timeoutTimer = null;
    let killTimer = null;
    let exitFallback = null;
    let stdout = '';
    let stdoutChars = 0;
    let stderr = '';
    let child = null;

    const stdoutCap = Number.isFinite(maxStdoutBytes) && maxStdoutBytes > 0
      ? Math.floor(maxStdoutBytes)
      : Infinity;

    const clearTimers = () => {
      if (timeoutTimer !== null) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (killTimer !== null) {
        clearTimeout(killTimer);
        killTimer = null;
      }
      if (exitFallback !== null) {
        clearImmediate(exitFallback);
        exitFallback = null;
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve(result);
    };

    const spawnOptions = { stdio: ['pipe', 'pipe', 'pipe'] };
    if (cwd !== undefined && cwd !== null && cwd !== '') spawnOptions.cwd = cwd;
    if (env !== undefined && env !== null) spawnOptions.env = env;

    try {
      child = spawnImpl(codexBin, args, spawnOptions);
    } catch (err) {
      finish({
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        spawnError: spawnErrorText(err),
      });
      return;
    }
    if (!child) {
      finish({
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        spawnError: 'spawnImpl returned no child process',
      });
      return;
    }

    // Decode at the stream level so multi-byte UTF-8 split across chunks survives.
    try { child.stdout?.setEncoding?.('utf8'); } catch { /* fake streams may not support it */ }
    try { child.stderr?.setEncoding?.('utf8'); } catch { /* ignore */ }

    child.stdout?.on?.('data', (chunk) => {
      if (stdoutChars >= stdoutCap) return;
      const text = streamChunkText(chunk);
      if (stdoutCap === Infinity) {
        stdout += text;
        return;
      }
      const remaining = stdoutCap - stdoutChars;
      const piece = text.length > remaining ? text.slice(0, remaining) : text;
      stdout += piece;
      stdoutChars += piece.length;
    });

    child.stderr?.on?.('data', (chunk) => {
      stderr += streamChunkText(chunk);
    });

    // Feed the prompt and close stdin so codex does not wait for more input.
    const stdinStream = child.stdin;
    if (stdinStream) {
      stdinStream.on?.('error', () => { /* EPIPE when codex exits before reading stdin */ });
      try {
        if (stdin !== undefined && stdin !== null) stdinStream.write(stdin);
        stdinStream.end();
      } catch { /* stdin may already be closed (e.g. spawn error) */ }
    }

    child.on('error', (err) => {
      finish({
        exitCode: null,
        signal: null,
        stdout,
        stderr,
        timedOut,
        spawnError: spawnErrorText(err),
      });
    });

    const streamFinished = (stream) => !stream
      || stream.readableEnded === true
      || stream.destroyed === true
      || stream.readable === false;

    child.on('exit', (code, signal) => {
      exited = true;
      exitInfo = { code: code ?? null, signal: signal ?? null };
      // Fallback for fake/closed children that emit 'exit' without 'close':
      // resolve once both stdio streams are already finished.
      if (!settled && streamFinished(child.stdout) && streamFinished(child.stderr)) {
        exitFallback = setImmediate(() => {
          exitFallback = null;
          if (settled) return;
          finish({
            exitCode: exitInfo.code,
            signal: exitInfo.signal,
            stdout,
            stderr,
            timedOut,
            spawnError: null,
          });
        });
        exitFallback.unref?.();
      }
    });

    child.on('close', (code, signal) => {
      exited = true;
      finish({
        exitCode: code ?? exitInfo?.code ?? null,
        signal: signal ?? exitInfo?.signal ?? null,
        stdout,
        stderr,
        timedOut,
        spawnError: null,
      });
    });

    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timeoutTimer = null;
        if (settled || exited) return;
        timedOut = true;
        try { child.kill('SIGTERM'); } catch { /* already gone */ }
        killTimer = setTimeout(() => {
          killTimer = null;
          if (settled || exited) return;
          try { child.kill('SIGKILL'); } catch { /* already gone */ }
        }, KILL_GRACE_MS);
        killTimer.unref?.();
      }, timeoutMs);
      timeoutTimer.unref?.();
    }
  });
}

/**
 * Run one codex task end-to-end: build args, spawn, parse stream, classify.
 *
 * ok = exitCode===0 && completed (turn.completed seen) && !timedOut.
 * status: 'timeout' when the timeout fired, 'completed' when ok, else 'failed'.
 * Validation errors are thrown as CodexFleetError; spawn failures are returned
 * as { ok:false, status:'failed', error }.
 */
export async function executeCodexTask({
  prompt,
  threadId,
  cwd,
  sandbox,
  model,
  reasoningEffort,
  timeoutMs,
  codexBin = DEFAULT_CODEX_BIN,
  spawnImpl,
  now = Date.now,
  outputSchemaPath,
} = {}) {
  if (typeof prompt !== 'string' || prompt.length === 0) {
    throw new CodexFleetError(ErrorCodes.INPUT, 'prompt must be a non-empty string');
  }
  if (typeof now !== 'function') {
    throw new CodexFleetError(ErrorCodes.INPUT, 'now must be a function');
  }

  const resuming = isNonEmptyString(threadId);
  const args = resuming
    ? buildResumeArgs({ cwd, sandbox, model, reasoningEffort, threadId })
    : buildExecArgs({ cwd, sandbox, model, reasoningEffort, outputSchemaPath });

  const startedAt = now();
  const run = await runCodex({
    args,
    stdin: prompt,
    timeoutMs,
    codexBin,
    spawnImpl,
  });
  const finishedAt = now();
  const elapsed = Number(finishedAt) - Number(startedAt);
  const durationMs = Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;

  const parsed = parseCodexJsonl(run.stdout);
  const stderrTail = run.stderr.length > STDERR_TAIL_CHARS
    ? run.stderr.slice(-STDERR_TAIL_CHARS)
    : run.stderr;

  const ok = run.exitCode === 0 && parsed.completed === true && run.timedOut === false;
  const status = run.timedOut ? 'timeout' : ok ? 'completed' : 'failed';

  let error = null;
  if (!ok) {
    error = parsed.error;
    if (error === null && run.spawnError) error = run.spawnError;
    if (error === null && run.timedOut) {
      error = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
        ? `Codex timed out after ${timeoutMs}ms`
        : 'Codex timed out';
    }
    if (error === null) {
      const stderrText = stderrTail.trim();
      if (stderrText !== '') error = stderrText;
      else if (parsed.turnFailed) error = 'Codex turn failed';
      else if (run.signal) error = `Codex terminated by signal ${run.signal}`;
      else if (run.exitCode !== 0) error = `Codex exited with code ${run.exitCode}`;
      else error = 'Codex did not complete a turn';
    }
  }

  return {
    ok,
    status,
    exitCode: run.exitCode,
    signal: run.signal,
    timedOut: run.timedOut,
    threadId: parsed.threadId ?? (resuming ? threadId : null),
    finalText: parsed.finalText,
    usage: parsed.usage,
    warnings: parsed.warnings,
    error,
    events: parsed.events,
    stderrTail,
    durationMs,
  };
}
