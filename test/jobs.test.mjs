import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createJobStore,
  summarizeJob,
  JOB_ID_RE,
  JOB_STATES,
  MAX_JOB_BYTES,
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
} from '../lib/jobs.mjs';
import { CodexFleetError, ErrorCodes } from '../lib/errors.mjs';

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-fleet-jobs-'));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeJob(overrides = {}) {
  return {
    jobId: 'job-abc123',
    kind: 'dispatch',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    state: 'queued',
    cwd: '/tmp/work',
    options: {
      concurrency: 2,
      timeoutMs: 1000,
      sandbox: 'read-only',
      model: '',
      reasoningEffort: '',
    },
    tasks: [
      {
        taskId: 't1',
        name: 'one',
        threadId: null,
        status: 'queued',
        prompt: 'secret prompt text',
        finalText: '',
      },
    ],
    ...overrides,
  };
}

async function rejectsWithCode(promise, code) {
  let caught;
  try {
    await promise;
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected rejection with code ${code}, but promise resolved`);
  assert.ok(
    caught instanceof CodexFleetError,
    `expected CodexFleetError, got ${caught?.constructor?.name}: ${caught}`,
  );
  assert.equal(caught.code, code);
  return caught;
}

function throwsWithCode(fn, code) {
  let caught;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(caught, `expected throw with code ${code}, but function returned`);
  assert.ok(
    caught instanceof CodexFleetError,
    `expected CodexFleetError, got ${caught?.constructor?.name}: ${caught}`,
  );
  assert.equal(caught.code, code);
  return caught;
}

function jobFiles(stateDir) {
  const jobsDir = path.join(stateDir, 'jobs');
  if (!fs.existsSync(jobsDir)) return [];
  return fs.readdirSync(jobsDir).sort();
}

test('jobFilePath resolves valid ids under <stateDir>/jobs and rejects bad/traversal ids', (t) => {
  const dir = makeTempDir(t);
  const stateDir = path.join(dir, 'state');
  const store = createJobStore({ stateDir });

  assert.equal(
    store.jobFilePath('job-abc123'),
    path.join(stateDir, 'jobs', 'job-abc123.json'),
  );
  assert.equal(
    store.jobFilePath('job-abc1'),
    path.join(stateDir, 'jobs', 'job-abc1.json'),
  );
  assert.equal(
    store.jobFilePath(`job-${'a'.repeat(64)}`),
    path.join(stateDir, 'jobs', `job-${'a'.repeat(64)}.json`),
  );

  const invalidIds = [
    '../job-abc1',
    'job-abc1/../../etc/passwd',
    'job-abc1/evil',
    'job-abc\\evil',
    '..\\job-abc1',
    'job-abc1\u0000',
    'job-abc1\n',
    'job-ABC1',
    'job-ab',
    'job-',
    `job-${'a'.repeat(65)}`,
    'job-abc1.json',
    'evil-job-abc1',
    '',
    '   ',
    null,
    undefined,
    42,
    {},
  ];
  for (const bad of invalidIds) {
    const err = throwsWithCode(() => store.jobFilePath(bad), ErrorCodes.INPUT);
    assert.ok(!err.message.includes('\n'), 'error message must be single line');
  }
  // Nothing was created by jobFilePath.
  assert.equal(fs.existsSync(path.join(stateDir, 'jobs')), false);
});

test('ensureDir creates stateDir/jobs recursively with 0700 and is idempotent', async (t) => {
  const dir = makeTempDir(t);
  const stateDir = path.join(dir, 'nested', 'state');
  const store = createJobStore({ stateDir });

  const returned = await store.ensureDir();
  assert.equal(returned, path.join(stateDir, 'jobs'));
  assert.ok(fs.statSync(stateDir).isDirectory());
  assert.ok(fs.statSync(path.join(stateDir, 'jobs')).isDirectory());
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(stateDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(path.join(stateDir, 'jobs')).mode & 0o777, 0o700);
  }

  await store.ensureDir();
  assert.deepEqual(jobFiles(stateDir), []);
});

test('saveJob/loadJob round trip writes 0600 file with no temp leftovers and default updatedAt', async (t) => {
  const dir = makeTempDir(t);
  const stateDir = path.join(dir, 'state');
  const fixedNow = Date.parse('2026-02-02T03:04:05.000Z');
  const store = createJobStore({ stateDir, now: () => fixedNow });
  const job = makeJob({ updatedAt: undefined });

  const saved = await store.saveJob(job);
  assert.equal(saved.updatedAt, '2026-02-02T03:04:05.000Z');
  assert.equal(job.updatedAt, undefined, 'saveJob must not mutate caller input');

  const filePath = store.jobFilePath(job.jobId);
  assert.ok(fs.existsSync(filePath));
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  }
  assert.deepEqual(jobFiles(stateDir), [`${job.jobId}.json`]);

  const loaded = await store.loadJob(job.jobId);
  assert.deepEqual(loaded, saved);

  // Overwrite updates the job in place without creating extra files.
  const updated = makeJob({
    state: 'completed',
    updatedAt: '2026-02-02T04:00:00.000Z',
    tasks: [
      { taskId: 't1', name: 'one', threadId: 'th-1', status: 'completed', finalText: 'done' },
      { taskId: 't2', name: 'two', threadId: null, status: 'failed', error: 'boom' },
    ],
  });
  await store.saveJob(updated);
  assert.deepEqual(await store.loadJob(job.jobId), updated);
  assert.deepEqual(jobFiles(stateDir), [`${job.jobId}.json`]);
});

test('saveJob supports an injected clock returning an ISO string and a flat fsImpl object', async (t) => {
  const dir = makeTempDir(t);
  const stateDir = path.join(dir, 'state');
  let calls = 0;
  const flatFs = {
    mkdir: (...args) => {
      calls += 1;
      return fs.promises.mkdir(...args);
    },
    chmod: (...args) => fs.promises.chmod(...args),
    writeFile: (...args) => fs.promises.writeFile(...args),
    rename: (...args) => fs.promises.rename(...args),
    readFile: (...args) => fs.promises.readFile(...args),
    readdir: (...args) => fs.promises.readdir(...args),
    unlink: (...args) => fs.promises.unlink(...args),
  };
  const store = createJobStore({
    stateDir,
    now: () => '2026-03-03T00:00:00.000Z',
    fsImpl: flatFs,
  });
  const job = makeJob({ jobId: 'job-flat-fs', updatedAt: undefined });
  const saved = await store.saveJob(job);
  assert.equal(saved.updatedAt, '2026-03-03T00:00:00.000Z');
  assert.ok(calls > 0, 'fsImpl must be used for filesystem operations');
  assert.deepEqual(await store.loadJob('job-flat-fs'), saved);
});

test('saveJob validates jobId, tasks and state with INPUT and writes nothing', async (t) => {
  const dir = makeTempDir(t);
  const stateDir = path.join(dir, 'state');
  const store = createJobStore({ stateDir });

  const badJobs = [
    null,
    undefined,
    'job',
    42,
    [],
    makeJob({ jobId: '../job-abc1' }),
    makeJob({ jobId: 'job-abc1/evil' }),
    makeJob({ jobId: 'job-ABCD' }),
    makeJob({ jobId: 'job-a' }),
    makeJob({ jobId: `job-${'a'.repeat(65)}` }),
    makeJob({ tasks: undefined }),
    makeJob({ tasks: {} }),
    makeJob({ tasks: 'nope' }),
    makeJob({ state: 'done' }),
    makeJob({ state: '' }),
    makeJob({ state: undefined }),
  ];
  for (const bad of badJobs) {
    await rejectsWithCode(store.saveJob(bad), ErrorCodes.INPUT);
  }
  assert.equal(fs.existsSync(path.join(stateDir, 'jobs')), false);
  assert.equal(JOB_STATES.includes('completed'), true);
  assert.match(`job-abc123`, JOB_ID_RE);
});

test('saveJob writes a randomly named temp file (0600) then renames it atomically', async (t) => {
  const dir = makeTempDir(t);
  const stateDir = path.join(dir, 'state');
  const writes = [];
  const renames = [];
  const dirmodes = [];
  const mockFs = {
    promises: {
      mkdir: async (p, opts) => {
        dirmodes.push(opts?.mode);
        return fs.promises.mkdir(p, opts);
      },
      chmod: (...args) => fs.promises.chmod(...args),
      unlink: (...args) => fs.promises.unlink(...args),
      readFile: (...args) => fs.promises.readFile(...args),
      readdir: (...args) => fs.promises.readdir(...args),
      writeFile: async (p, data, opts) => {
        writes.push({ path: p, data, opts });
        return fs.promises.writeFile(p, data, opts);
      },
      rename: async (src, dst) => {
        renames.push({ src, dst });
        return fs.promises.rename(src, dst);
      },
    },
  };
  const store = createJobStore({ stateDir, fsImpl: mockFs });
  const job = makeJob({ jobId: 'job-atomic1' });
  await store.saveJob(job);
  await store.saveJob(job);

  assert.equal(writes.length, 2);
  assert.equal(renames.length, 2);
  assert.equal(dirmodes[0], 0o700);
  const jobsDir = path.join(stateDir, 'jobs');
  const finalPath = path.join(jobsDir, 'job-atomic1.json');
  for (let i = 0; i < 2; i += 1) {
    const tmp = writes[i].path;
    assert.notEqual(tmp, finalPath);
    assert.equal(path.dirname(tmp), jobsDir);
    assert.match(path.basename(tmp), /^\.job-atomic1\.[0-9a-f]{16}\.tmp$/);
    assert.equal(writes[i].opts.mode, 0o600);
    assert.equal(writes[i].opts.encoding, 'utf8');
    assert.equal(renames[i].src, tmp);
    assert.equal(renames[i].dst, finalPath);
    assert.equal(typeof writes[i].data, 'string');
    assert.equal(JSON.parse(writes[i].data).jobId, 'job-atomic1');
  }
  assert.notEqual(writes[0].path, writes[1].path, 'temp names must be random per write');
  assert.deepEqual(jobFiles(stateDir), ['job-atomic1.json']);
  assert.deepEqual(await store.loadJob('job-atomic1'), job);
});

test('saveJob cleans up the temp file and keeps the old job when rename fails', async (t) => {
  const dir = makeTempDir(t);
  const stateDir = path.join(dir, 'state');
  const goodStore = createJobStore({ stateDir });
  const original = makeJob({ jobId: 'job-keepold', state: 'queued' });
  await goodStore.saveJob(original);

  const unlinked = [];
  const failingFs = {
    promises: {
      mkdir: fs.promises.mkdir,
      chmod: fs.promises.chmod,
      writeFile: fs.promises.writeFile,
      readFile: fs.promises.readFile,
      readdir: fs.promises.readdir,
      unlink: async (p) => {
        unlinked.push(p);
        return fs.promises.unlink(p);
      },
      rename: async () => {
        const err = new Error('simulated rename failure');
        err.code = 'EIO';
        throw err;
      },
    },
  };
  const store = createJobStore({ stateDir, fsImpl: failingFs });
  const err = await rejectsWithCode(
    store.saveJob(makeJob({ jobId: 'job-keepold', state: 'completed' })),
    ErrorCodes.STATE,
  );
  assert.ok(err.cause);
  assert.equal(err.cause.code, 'EIO');
  assert.equal(unlinked.length, 1);
  assert.match(path.basename(unlinked[0]), /^\.job-keepold\.[0-9a-f]{16}\.tmp$/);
  // Old content untouched and no temp files remain.
  assert.deepEqual(await goodStore.loadJob('job-keepold'), original);
  assert.deepEqual(jobFiles(stateDir), ['job-keepold.json']);
});

test('saveJob cleans up a partially written temp file when writeFile fails', async (t) => {
  const dir = makeTempDir(t);
  const stateDir = path.join(dir, 'state');
  const failingFs = {
    promises: {
      mkdir: fs.promises.mkdir,
      chmod: fs.promises.chmod,
      readFile: fs.promises.readFile,
      readdir: fs.promises.readdir,
      rename: fs.promises.rename,
      unlink: fs.promises.unlink,
      writeFile: async (p, data, opts) => {
        await fs.promises.writeFile(p, data, opts);
        const err = new Error('simulated disk full');
        err.code = 'ENOSPC';
        throw err;
      },
    },
  };
  const store = createJobStore({ stateDir, fsImpl: failingFs });
  const err = await rejectsWithCode(store.saveJob(makeJob({ jobId: 'job-partial1' })), ErrorCodes.STATE);
  assert.equal(err.cause?.code, 'ENOSPC');
  assert.deepEqual(jobFiles(stateDir), []);
  await rejectsWithCode(store.loadJob('job-partial1'), ErrorCodes.NOT_FOUND);
});

test('chmod failures are best effort and never break ensureDir/saveJob', async (t) => {
  const dir = makeTempDir(t);
  const stateDir = path.join(dir, 'state');
  const bestEffortFs = {
    promises: {
      mkdir: fs.promises.mkdir,
      writeFile: fs.promises.writeFile,
      rename: fs.promises.rename,
      readFile: fs.promises.readFile,
      readdir: fs.promises.readdir,
      unlink: fs.promises.unlink,
      chmod: async () => {
        const err = new Error('chmod not permitted');
        err.code = 'EPERM';
        throw err;
      },
    },
  };
  const store = createJobStore({ stateDir, fsImpl: bestEffortFs });
  await store.ensureDir();
  const job = makeJob({ jobId: 'job-chmod1' });
  await store.saveJob(job);
  assert.deepEqual(await store.loadJob('job-chmod1'), job);
  assert.deepEqual(jobFiles(stateDir), ['job-chmod1.json']);
});

test('loadJob throws NOT_FOUND for missing jobs and STATE for corrupt JSON or bad shape', async (t) => {
  const dir = makeTempDir(t);
  const stateDir = path.join(dir, 'state');
  const store = createJobStore({ stateDir });

  // Missing directory and missing file.
  await rejectsWithCode(store.loadJob('job-missing1'), ErrorCodes.NOT_FOUND);
  await store.ensureDir();
  await rejectsWithCode(store.loadJob('job-missing1'), ErrorCodes.NOT_FOUND);

  // Path traversal / invalid ids are rejected before touching the filesystem.
  await rejectsWithCode(store.loadJob('../job-abc1'), ErrorCodes.INPUT);
  await rejectsWithCode(store.loadJob('job-abc1/../../etc/passwd'), ErrorCodes.INPUT);
  await rejectsWithCode(store.loadJob(''), ErrorCodes.INPUT);

  const jobsDir = path.join(stateDir, 'jobs');
  const writeRaw = (jobId, raw) => fs.writeFileSync(path.join(jobsDir, `${jobId}.json`), raw);

  writeRaw('job-badjson', '{not valid json');
  await rejectsWithCode(store.loadJob('job-badjson'), ErrorCodes.STATE);

  writeRaw('job-emptyfile', '');
  await rejectsWithCode(store.loadJob('job-emptyfile'), ErrorCodes.STATE);

  const valid = makeJob({ jobId: 'job-badshape' });
  const badShapes = [
    'null',
    '[]',
    '"string"',
    '42',
    JSON.stringify({ ...valid, jobId: 'job-other1' }),
    JSON.stringify({ ...valid, tasks: 'nope' }),
    JSON.stringify({ ...valid, tasks: null }),
    JSON.stringify({ ...valid, state: 'bogus' }),
    JSON.stringify({ ...valid, state: undefined }),
    JSON.stringify({ jobId: 'job-badshape', state: 'queued' }),
  ];
  for (const raw of badShapes) {
    writeRaw('job-badshape', raw);
    await rejectsWithCode(store.loadJob('job-badshape'), ErrorCodes.STATE);
  }
});

test('listJobs returns empty when the jobs directory is missing', async (t) => {
  const dir = makeTempDir(t);
  const store = createJobStore({ stateDir: path.join(dir, 'state') });
  assert.deepEqual(await store.listJobs(), []);
  assert.deepEqual(await store.listJobs({ limit: 1 }), []);
  await store.ensureDir();
  assert.deepEqual(await store.listJobs(), []);
});

test('listJobs sorts by createdAt descending with deterministic ties, summarizes and honors limit', async (t) => {
  const dir = makeTempDir(t);
  const stateDir = path.join(dir, 'state');
  const store = createJobStore({ stateDir });

  await store.saveJob(
    makeJob({
      jobId: 'job-oldest',
      createdAt: '2025-12-31T00:00:00.000Z',
      updatedAt: '2025-12-31T00:00:00.000Z',
      tasks: [{ taskId: 't1', status: 'cancelled', prompt: 'x'.repeat(50) }],
    }),
  );
  await store.saveJob(
    makeJob({
      jobId: 'job-jan1',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }),
  );
  await store.saveJob(
    makeJob({
      jobId: 'job-feb1',
      createdAt: '2026-02-01T00:00:00.000Z',
      updatedAt: '2026-02-01T00:00:00.000Z',
      state: 'running',
    }),
  );
  await store.saveJob(
    makeJob({
      jobId: 'job-mar-b',
      createdAt: '2026-03-01T00:00:00.000Z',
      updatedAt: '2026-03-01T00:00:00.000Z',
      state: 'completed',
      tasks: [
        { taskId: 't1', name: 'a', status: 'completed', threadId: 'th-a', finalText: 'secret final' },
        { taskId: 't2', name: 'b', status: 'failed', error: 'boom' },
      ],
    }),
  );
  await store.saveJob(
    makeJob({
      jobId: 'job-mar-a',
      createdAt: '2026-03-01T00:00:00.000Z',
      updatedAt: '2026-03-02T00:00:00.000Z',
      state: 'partial',
    }),
  );

  const all = await store.listJobs();
  assert.deepEqual(
    all.map((j) => j.jobId),
    ['job-mar-a', 'job-mar-b', 'job-feb1', 'job-jan1', 'job-oldest'],
  );
  assert.equal(all.length, 5);
  assert.equal(DEFAULT_LIST_LIMIT, 50);
  assert.equal(MAX_LIST_LIMIT, 200);

  // Summaries are compact: no prompts/finalText/record payloads.
  const marB = all.find((j) => j.jobId === 'job-mar-b');
  assert.equal(marB.state, 'completed');
  assert.equal(marB.taskCount, 2);
  assert.deepEqual(marB.taskStatusCounts, { completed: 1, failed: 1 });
  assert.deepEqual(marB.tasks, [
    { taskId: 't1', name: 'a', status: 'completed', threadId: 'th-a', error: null },
    { taskId: 't2', name: 'b', status: 'failed', threadId: null, error: 'boom' },
  ]);
  assert.equal(marB.tasks[0].prompt, undefined);
  assert.equal(marB.tasks[0].finalText, undefined);
  assert.equal(marB.kind, 'dispatch');
  assert.deepEqual(marB.options, makeJob().options);
  assert.equal(JSON.stringify(all).includes('secret final'), false);

  assert.deepEqual(
    (await store.listJobs({ limit: 2 })).map((j) => j.jobId),
    ['job-mar-a', 'job-mar-b'],
  );
  assert.deepEqual(
    (await store.listJobs({ limit: 1 })).map((j) => j.jobId),
    ['job-mar-a'],
  );
  assert.equal((await store.listJobs({ limit: 200 })).length, 5);

  for (const badLimit of [0, -1, 201, 1.5, Number.NaN, Infinity, '5', '2', {}]) {
    await rejectsWithCode(store.listJobs({ limit: badLimit }), ErrorCodes.INPUT);
  }
  assert.equal(summarizeJob(makeJob()).jobId, 'job-abc123');
});

test('listJobs skips corrupt, wrong-shape, directory and non-json entries and logs them', async (t) => {
  const dir = makeTempDir(t);
  const stateDir = path.join(dir, 'state');
  const warnings = [];
  const store = createJobStore({
    stateDir,
    logger: { warn: (line) => warnings.push(line) },
  });
  await store.saveJob(
    makeJob({ jobId: 'job-good1', createdAt: '2026-04-01T00:00:00.000Z' }),
  );
  await store.saveJob(
    makeJob({ jobId: 'job-good2', createdAt: '2026-05-01T00:00:00.000Z' }),
  );

  const jobsDir = path.join(stateDir, 'jobs');
  fs.writeFileSync(path.join(jobsDir, 'broken.json'), '{oops');
  fs.writeFileSync(
    path.join(jobsDir, 'job-badshape.json'),
    JSON.stringify({ jobId: 'job-badshape', state: 'queued' }),
  );
  fs.writeFileSync(
    path.join(jobsDir, 'job-wrongid.json'),
    JSON.stringify(makeJob({ jobId: 'job-other1' })),
  );
  fs.writeFileSync(path.join(jobsDir, 'not-a-job.json'), JSON.stringify(makeJob()));
  fs.writeFileSync(path.join(jobsDir, 'README.txt'), 'ignore me');
  fs.writeFileSync(path.join(jobsDir, '.job-hidden.json'), JSON.stringify(makeJob()));
  fs.mkdirSync(path.join(jobsDir, 'dir.json'));
  fs.writeFileSync(path.join(jobsDir, '.job-good1.abcdef0123456789.tmp'), 'partial');

  const listed = await store.listJobs();
  assert.deepEqual(listed.map((j) => j.jobId), ['job-good2', 'job-good1']);

  const named = ['broken.json', 'job-badshape.json', 'job-wrongid.json', 'not-a-job.json', 'dir.json'];
  assert.equal(warnings.length, named.length);
  for (const name of named) {
    const matching = warnings.filter((line) => line.includes(name));
    assert.equal(matching.length, 1, `expected one warning for ${name}, got ${warnings.join(' | ')}`);
    assert.ok(!matching[0].includes('\n'), 'warning must be single line');
    assert.match(matching[0], /^\[codex-fleet\] skipped job file /);
  }
  // Bad files never poison limit or ordering.
  assert.deepEqual(
    (await store.listJobs({ limit: 1 })).map((j) => j.jobId),
    ['job-good2'],
  );
});

test('saveJob rejects serialized jobs over 8 MiB with STATE and writes nothing', async (t) => {
  const dir = makeTempDir(t);
  const stateDir = path.join(dir, 'state');
  let writeCalls = 0;
  const spyFs = {
    promises: {
      mkdir: fs.promises.mkdir,
      chmod: fs.promises.chmod,
      unlink: fs.promises.unlink,
      readFile: fs.promises.readFile,
      readdir: fs.promises.readdir,
      rename: fs.promises.rename,
      writeFile: async (...args) => {
        writeCalls += 1;
        return fs.promises.writeFile(...args);
      },
    },
  };
  const store = createJobStore({ stateDir, fsImpl: spyFs });
  assert.equal(MAX_JOB_BYTES, 8 * 1024 * 1024);

  const tooBig = makeJob({
    jobId: 'job-huge1',
    tasks: [{ taskId: 't1', status: 'queued', prompt: 'x'.repeat(MAX_JOB_BYTES + 1) }],
  });
  await rejectsWithCode(store.saveJob(tooBig), ErrorCodes.STATE);
  assert.equal(writeCalls, 0, 'oversized job must be rejected before any file is written');
  assert.equal(fs.existsSync(store.jobFilePath('job-huge1')), false);

  // Byte length (not JS string length) is what matters: 3M CJK chars = 9 MiB UTF-8.
  const multibyte = makeJob({
    jobId: 'job-huge2',
    tasks: [{ taskId: 't1', status: 'queued', prompt: '中'.repeat(3 * 1024 * 1024) }],
  });
  await rejectsWithCode(store.saveJob(multibyte), ErrorCodes.STATE);
  assert.equal(writeCalls, 0);
  assert.deepEqual(jobFiles(stateDir), []);
});

test('CodexFleetError instances carry expected codes for every failure path', async (t) => {
  const dir = makeTempDir(t);
  const stateDir = path.join(dir, 'state');
  const store = createJobStore({ stateDir });
  await store.saveJob(makeJob({ jobId: 'job-codes1' }));

  const notFound = await rejectsWithCode(store.loadJob('job-nope1'), ErrorCodes.NOT_FOUND);
  assert.equal(notFound.name, 'CodexFleetError');
  assert.equal(ErrorCodes.INPUT, 'INPUT');
  assert.equal(ErrorCodes.NOT_FOUND, 'NOT_FOUND');
  assert.equal(ErrorCodes.STATE, 'STATE');
});
