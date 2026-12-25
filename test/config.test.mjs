import test from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { CodexFleetError, ErrorCodes, toFailure } from '../lib/errors.mjs';
import { Config, defaultConfig, normalizeConfig } from '../lib/config.mjs';

const EXPECTED_DEFAULTS = Object.freeze({
  stateDir: '/root/.dsh/state/codex-fleet',
  codexBin: 'codex',
  defaultCwd: '',
  defaultModel: '',
  defaultReasoningEffort: '',
  defaultSandbox: 'read-only',
  defaultTimeoutMs: 600000,
  maxConcurrency: 4,
  maxTasksPerDispatch: 500,
  allowDangerousSandbox: false,
});

const SANDBOX_MODES = [
  'read-only',
  'workspace-write',
  'dangerously-bypass-approvals-and-sandbox',
];

function expectConfigError(fn, pattern, label = '') {
  let thrown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `expected a CONFIG error${label ? ' for ' + label : ''}`);
  assert.ok(thrown instanceof Error, `expected Error for ${label}`);
  assert.ok(thrown instanceof CodexFleetError, `expected CodexFleetError for ${label}`);
  assert.equal(thrown.name, 'CodexFleetError', `name for ${label}`);
  assert.equal(thrown.code, ErrorCodes.CONFIG, `code for ${label}`);
  assert.equal(typeof thrown.message, 'string', `message type for ${label}`);
  assert.ok(thrown.message.length > 0, `message empty for ${label}`);
  assert.ok(thrown.message.length <= 500, `message too long for ${label}`);
  assert.equal(/[\r\n\t]/.test(thrown.message), false, `message not single line for ${label}`);
  if (pattern) assert.match(thrown.message, pattern, `message for ${label}`);
  return thrown;
}

test('defaultConfig is frozen and matches the contract defaults exactly', () => {
  assert.ok(Object.isFrozen(defaultConfig));
  assert.deepEqual(defaultConfig, EXPECTED_DEFAULTS);
  assert.deepEqual(Object.keys(defaultConfig), Object.keys(EXPECTED_DEFAULTS));
});

test('normalizeConfig() returns fresh copies of the defaults', () => {
  const a = normalizeConfig();
  const b = normalizeConfig();
  assert.deepEqual(a, EXPECTED_DEFAULTS);
  assert.deepEqual(Object.keys(a), Object.keys(EXPECTED_DEFAULTS));
  assert.notEqual(a, defaultConfig);
  assert.notEqual(a, b);
  a.stateDir = '/tmp/mutated';
  a.allowDangerousSandbox = true;
  assert.equal(defaultConfig.stateDir, '/root/.dsh/state/codex-fleet');
  assert.equal(defaultConfig.allowDangerousSandbox, false);
  assert.deepEqual(b, EXPECTED_DEFAULTS);
});

test('missing, null, undefined fields, unknown keys and options fall back to defaults', () => {
  const raws = [
    undefined,
    null,
    {},
    { unknownKey: 'ignored', another: 123 },
    { stateDir: undefined, maxConcurrency: undefined, allowDangerousSandbox: undefined },
  ];
  for (const raw of raws) {
    assert.deepEqual(normalizeConfig(raw, {}), EXPECTED_DEFAULTS);
  }
  assert.deepEqual(normalizeConfig(undefined, { reserved: true }), EXPECTED_DEFAULTS);
  assert.deepEqual(normalizeConfig({}, { stateDir: '/tmp/ignored-option' }), EXPECTED_DEFAULTS);
});

test('normalizeConfig rejects non-object raw configurations', () => {
  for (const raw of ['nope', 42, true, [], ['/tmp'], () => {}]) {
    expectConfigError(() => normalizeConfig(raw), /插件配置必须是对象/, String(raw));
  }
});

test('stateDir defaults, accepts absolute paths, trims and normalizes them', () => {
  assert.equal(normalizeConfig().stateDir, '/root/.dsh/state/codex-fleet');
  assert.equal(normalizeConfig({}).stateDir, '/root/.dsh/state/codex-fleet');

  const custom = '/tmp/dsh-codex-fleet-test/state';
  assert.equal(normalizeConfig({ stateDir: custom }).stateDir, resolve(custom));
  assert.equal(normalizeConfig({ stateDir: '  /tmp/fleet/state  ' }).stateDir, '/tmp/fleet/state');
  assert.equal(
    normalizeConfig({ stateDir: '/tmp/fleet/a/../b/' }).stateDir,
    resolve('/tmp/fleet/b'),
  );
  assert.equal(normalizeConfig({ stateDir: '/' }).stateDir, '/');
});

test('stateDir rejects empty, relative and non-string values', () => {
  const cases = [
    ['empty', ''],
    ['spaces', '   '],
    ['relative', 'state/codex-fleet'],
    ['dot-relative', './state'],
    ['parent-relative', '../state'],
    ['null', null],
    ['number', 123],
    ['boolean', true],
    ['array', []],
    ['object', {}],
    ['nul', '/tmp/state\0bad'],
  ];
  for (const [label, value] of cases) {
    expectConfigError(
      () => normalizeConfig({ stateDir: value }),
      /stateDir/,
      label,
    );
  }
});

test('codexBin defaults to codex, trims, and rejects empty or non-string values', () => {
  assert.equal(normalizeConfig().codexBin, 'codex');
  assert.equal(normalizeConfig({ codexBin: '/opt/bin/codex' }).codexBin, '/opt/bin/codex');
  assert.equal(normalizeConfig({ codexBin: '  /usr/local/bin/codex  ' }).codexBin, '/usr/local/bin/codex');
  assert.equal(normalizeConfig({ codexBin: '  codex  ' }).codexBin, 'codex');

  for (const [label, value] of [
    ['empty', ''],
    ['spaces', '   '],
    ['null', null],
    ['number', 123],
    ['boolean', false],
    ['array', []],
    ['object', {}],
    ['nul', 'co\0dex'],
  ]) {
    expectConfigError(() => normalizeConfig({ codexBin: value }), /codexBin/, label);
  }
});

test('defaultCwd defaults to empty, trims, allows relative and absolute paths', () => {
  assert.equal(normalizeConfig().defaultCwd, '');
  assert.equal(normalizeConfig({ defaultCwd: '' }).defaultCwd, '');
  assert.equal(normalizeConfig({ defaultCwd: '   ' }).defaultCwd, '');
  assert.equal(normalizeConfig({ defaultCwd: '  /tmp/project  ' }).defaultCwd, '/tmp/project');
  assert.equal(normalizeConfig({ defaultCwd: 'work/sub' }).defaultCwd, 'work/sub');

  for (const [label, value] of [
    ['null', null],
    ['number', 1],
    ['boolean', true],
    ['array', []],
    ['object', {}],
    ['nul', '/tmp/\0project'],
  ]) {
    expectConfigError(() => normalizeConfig({ defaultCwd: value }), /defaultCwd/, label);
  }
});

test('defaultModel defaults to empty, trims, and rejects non-string values', () => {
  assert.equal(normalizeConfig().defaultModel, '');
  assert.equal(normalizeConfig({ defaultModel: '   ' }).defaultModel, '');
  assert.equal(normalizeConfig({ defaultModel: '  gpt-5-codex  ' }).defaultModel, 'gpt-5-codex');

  for (const [label, value] of [
    ['null', null],
    ['number', 5],
    ['boolean', false],
    ['array', []],
    ['object', {}],
    ['nul', 'gpt\0x'],
  ]) {
    expectConfigError(() => normalizeConfig({ defaultModel: value }), /defaultModel/, label);
  }
});

test('defaultReasoningEffort defaults to empty, trims, and rejects non-string values', () => {
  assert.equal(normalizeConfig().defaultReasoningEffort, '');
  assert.equal(normalizeConfig({ defaultReasoningEffort: '  ' }).defaultReasoningEffort, '');
  assert.equal(
    normalizeConfig({ defaultReasoningEffort: '  high  ' }).defaultReasoningEffort,
    'high',
  );
  assert.equal(normalizeConfig({ defaultReasoningEffort: 'xhigh' }).defaultReasoningEffort, 'xhigh');

  for (const [label, value] of [
    ['null', null],
    ['number', 3],
    ['boolean', false],
    ['array', []],
    ['object', {}],
    ['nul', 'high\0'],
  ]) {
    expectConfigError(
      () => normalizeConfig({ defaultReasoningEffort: value }),
      /defaultReasoningEffort/,
      label,
    );
  }
});

test('defaultSandbox defaults to read-only and accepts exactly the three modes', () => {
  assert.equal(normalizeConfig().defaultSandbox, 'read-only');
  for (const mode of SANDBOX_MODES) {
    assert.equal(normalizeConfig({ defaultSandbox: mode }).defaultSandbox, mode);
  }
  assert.equal(normalizeConfig({ defaultSandbox: '  workspace-write  ' }).defaultSandbox, 'workspace-write');
  // Configuration only validates the value; the dispatcher gates dangerous mode.
  assert.equal(
    normalizeConfig({ defaultSandbox: 'dangerously-bypass-approvals-and-sandbox' }).defaultSandbox,
    'dangerously-bypass-approvals-and-sandbox',
  );

  for (const [label, value] of [
    ['empty', ''],
    ['spaces', '   '],
    ['missing-hyphen', 'readonly'],
    ['underscore', 'workspace_write'],
    ['false-name', 'danger-full-access'],
    ['uppercase', 'READ-ONLY'],
    ['unknown', 'bogus'],
    ['null', null],
    ['number', 1],
    ['boolean', true],
    ['array', []],
    ['object', {}],
  ]) {
    expectConfigError(() => normalizeConfig({ defaultSandbox: value }), /defaultSandbox/, label);
  }
});

test('defaultTimeoutMs defaults to 600000 and accepts positive finite numbers', () => {
  assert.equal(normalizeConfig().defaultTimeoutMs, 600000);
  for (const value of [1, 250.5, 600000, 3600000]) {
    assert.equal(normalizeConfig({ defaultTimeoutMs: value }).defaultTimeoutMs, value);
  }

  for (const [label, value] of [
    ['zero', 0],
    ['negative', -1],
    ['negative-fraction', -0.5],
    ['nan', NaN],
    ['infinity', Infinity],
    ['negative-infinity', -Infinity],
    ['string', '600000'],
    ['null', null],
    ['boolean', true],
    ['array', []],
    ['object', {}],
  ]) {
    expectConfigError(
      () => normalizeConfig({ defaultTimeoutMs: value }),
      /defaultTimeoutMs/,
      label,
    );
  }
});

test('maxConcurrency defaults to 4 and accepts integers 1..16', () => {
  assert.equal(normalizeConfig().maxConcurrency, 4);
  for (const value of [1, 2, 8, 16]) {
    assert.equal(normalizeConfig({ maxConcurrency: value }).maxConcurrency, value);
  }

  for (const [label, value] of [
    ['zero', 0],
    ['too-high', 17],
    ['negative', -1],
    ['fraction', 1.5],
    ['just-above-max', 16.0001],
    ['nan', NaN],
    ['infinity', Infinity],
    ['string', '4'],
    ['null', null],
    ['boolean', true],
    ['array', []],
    ['object', {}],
  ]) {
    expectConfigError(() => normalizeConfig({ maxConcurrency: value }), /maxConcurrency/, label);
  }
});

test('maxTasksPerDispatch defaults to 500 and accepts integers 1..500', () => {
  assert.equal(normalizeConfig().maxTasksPerDispatch, 500);
  for (const value of [1, 16, 32, 64, 500]) {
    assert.equal(normalizeConfig({ maxTasksPerDispatch: value }).maxTasksPerDispatch, value);
  }

  for (const [label, value] of [
    ['zero', 0],
    ['too-high', 501],
    ['negative', -1],
    ['fraction', 2.5],
    ['just-above-max', 500.0001],
    ['nan', NaN],
    ['infinity', Infinity],
    ['string', '16'],
    ['null', null],
    ['boolean', false],
    ['array', []],
    ['object', {}],
  ]) {
    expectConfigError(
      () => normalizeConfig({ maxTasksPerDispatch: value }),
      /maxTasksPerDispatch/,
      label,
    );
  }
});

test('allowDangerousSandbox defaults to false and accepts only booleans', () => {
  assert.equal(normalizeConfig().allowDangerousSandbox, false);
  assert.equal(normalizeConfig({ allowDangerousSandbox: false }).allowDangerousSandbox, false);
  assert.equal(normalizeConfig({ allowDangerousSandbox: true }).allowDangerousSandbox, true);

  for (const [label, value] of [
    ['string-false', 'false'],
    ['string-true', 'true'],
    ['zero', 0],
    ['one', 1],
    ['null', null],
    ['array', []],
    ['object', {}],
  ]) {
    expectConfigError(
      () => normalizeConfig({ allowDangerousSandbox: value }),
      /allowDangerousSandbox/,
      label,
    );
  }
});

test('normalizeConfig returns a fresh complete config for a fully customized frozen input', () => {
  const stateDir = resolve('/tmp/dsh-codex-fleet-test/custom-state');
  const raw = Object.freeze({
    stateDir,
    codexBin: '  /opt/codex/bin/codex  ',
    defaultCwd: '  /tmp/project  ',
    defaultModel: '  gpt-5-codex  ',
    defaultReasoningEffort: '  high  ',
    defaultSandbox: 'workspace-write',
    defaultTimeoutMs: 123456,
    maxConcurrency: 16,
    maxTasksPerDispatch: 64,
    allowDangerousSandbox: true,
    unknownKey: 'ignored',
  });
  const config = normalizeConfig(raw);
  assert.deepEqual(config, {
    stateDir,
    codexBin: '/opt/codex/bin/codex',
    defaultCwd: '/tmp/project',
    defaultModel: 'gpt-5-codex',
    defaultReasoningEffort: 'high',
    defaultSandbox: 'workspace-write',
    defaultTimeoutMs: 123456,
    maxConcurrency: 16,
    maxTasksPerDispatch: 64,
    allowDangerousSandbox: true,
  });
  assert.deepEqual(Object.keys(config), Object.keys(EXPECTED_DEFAULTS));
  assert.equal(Object.isFrozen(config), false);
  config.stateDir = '/tmp/mutated';
  assert.equal(raw.stateDir, stateDir);
  assert.equal(defaultConfig.stateDir, '/root/.dsh/state/codex-fleet');
});

test('Config exposes a frozen standard-schema v1 validator', () => {
  assert.ok(Object.isFrozen(Config));
  const standard = Config['~standard'];
  assert.ok(Object.isFrozen(standard));
  assert.equal(standard.version, 1);
  assert.equal(standard.vendor, 'dsh-codex-fleet');
  assert.equal(typeof standard.validate, 'function');
  assert.equal(typeof standard.validate(undefined).value, 'object');
});

test('Config validate returns {value} for valid input', () => {
  const standard = Config['~standard'];

  const defaults = standard.validate(undefined);
  assert.deepEqual(Object.keys(defaults), ['value']);
  assert.equal(defaults.issues, undefined);
  assert.deepEqual(defaults.value, EXPECTED_DEFAULTS);

  const fromNull = standard.validate(null);
  assert.deepEqual(Object.keys(fromNull), ['value']);
  assert.deepEqual(fromNull.value, EXPECTED_DEFAULTS);

  const custom = standard.validate({
    stateDir: '/tmp/fleet-state',
    maxConcurrency: 2,
    defaultSandbox: 'workspace-write',
    allowDangerousSandbox: true,
  });
  assert.deepEqual(Object.keys(custom), ['value']);
  assert.equal(custom.issues, undefined);
  assert.deepEqual(custom.value, {
    ...EXPECTED_DEFAULTS,
    stateDir: resolve('/tmp/fleet-state'),
    maxConcurrency: 2,
    defaultSandbox: 'workspace-write',
    allowDangerousSandbox: true,
  });
});

test('Config validate returns {issues:[{message}]} for invalid input', () => {
  const standard = Config['~standard'];
  const cases = [
    [{ stateDir: 'relative/path' }, /stateDir/],
    [{ stateDir: '' }, /stateDir/],
    [{ codexBin: '' }, /codexBin/],
    [{ defaultCwd: 42 }, /defaultCwd/],
    [{ defaultModel: null }, /defaultModel/],
    [{ defaultReasoningEffort: false }, /defaultReasoningEffort/],
    [{ defaultSandbox: 'bogus' }, /defaultSandbox/],
    [{ defaultTimeoutMs: 0 }, /defaultTimeoutMs/],
    [{ maxConcurrency: 17 }, /maxConcurrency/],
    [{ maxTasksPerDispatch: 0 }, /maxTasksPerDispatch/],
    [{ allowDangerousSandbox: 'yes' }, /allowDangerousSandbox/],
    ['nope', /插件配置必须是对象/],
    [[], /插件配置必须是对象/],
    [42, /插件配置必须是对象/],
  ];

  for (const [input, pattern] of cases) {
    const result = standard.validate(input);
    assert.deepEqual(Object.keys(result), ['issues']);
    assert.equal(result.value, undefined);
    assert.ok(Array.isArray(result.issues));
    assert.equal(result.issues.length, 1);
    assert.equal(typeof result.issues[0].message, 'string');
    assert.ok(result.issues[0].message.length > 0);
    assert.ok(result.issues[0].message.length <= 500);
    assert.match(result.issues[0].message, pattern);
  }
});

test('Config validate converts unexpected internal errors into a single issue', () => {
  const raw = {};
  Object.defineProperty(raw, 'stateDir', {
    enumerable: true,
    get() {
      throw new TypeError('getter exploded');
    },
  });
  const result = Config['~standard'].validate(raw);
  assert.deepEqual(Object.keys(result), ['issues']);
  assert.equal(result.value, undefined);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].message, '插件配置无效');
});

test('configuration errors convert to CONFIG failures through toFailure', () => {
  for (const raw of [
    { stateDir: 'relative' },
    { maxConcurrency: 0 },
    { maxTasksPerDispatch: 501 },
    { defaultSandbox: 'bogus' },
    { defaultTimeoutMs: -1 },
    { allowDangerousSandbox: 'true' },
    'not-an-object',
  ]) {
    let caught;
    try {
      normalizeConfig(raw);
    } catch (error) {
      caught = error;
    }
    assert.ok(caught instanceof CodexFleetError);
    const failure = toFailure(caught);
    assert.deepEqual(failure, {
      ok: false,
      code: ErrorCodes.CONFIG,
      message: caught.message,
    });
    assert.deepEqual(Object.keys(failure), ['ok', 'code', 'message']);
  }
});
