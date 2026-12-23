import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ConfigError, DEFAULT_CONFIG, configDifferences, parseConfig, resolveConfig } from '../template/scripts/quality-gate/config.mts';

test('resolveConfig returns the defaults for an empty object and ignores $schema', () => {
  assert.deepEqual(resolveConfig({ $schema: 'x' }), DEFAULT_CONFIG);
});

test('the config in the template spells out the defaults', () => {
  const template = readFileSync(join(import.meta.dirname, '../template/quality-gate.config.json'), 'utf8');
  assert.deepEqual(resolveConfig(JSON.parse(template)), DEFAULT_CONFIG);
});

test('resolveConfig merges partial sections over the defaults', () => {
  const config = resolveConfig({
    coverage: { tolerance: 0.5 },
    patchCoverage: { mode: 'block' },
    eslint: { qualityRules: { complexity: 10 } },
    exclude: ['generated/**'],
  });
  assert.equal(config.coverage.tolerance, 0.5);
  assert.equal(config.coverage.lcov, 'coverage/lcov.info');
  assert.equal(config.patchCoverage.mode, 'block');
  assert.equal(config.patchCoverage.threshold, 80);
  assert.deepEqual(config.eslint.qualityRules, { complexity: 10 });
  assert.deepEqual(config.exclude, ['generated/**']);
});

test('resolveConfig rejects unknown keys and wrong types', () => {
  assert.throws(() => resolveConfig({ untestedFiles: { mode: 'off' } }), /"untestedFiles.mode" must be "warn" or "block"/);
  assert.throws(() => resolveConfig({ newDependencies: { mode: 'fail' } }), /"newDependencies.mode" must be "warn" or "block"/);
  assert.throws(() => resolveConfig({ newDependencies: { sections: 'dependencies' } }), /"newDependencies.sections" must be an array of strings/);
  const bad: Array<[unknown, RegExp]> = [
    [[], /must be a JSON object/],
    [{ covrage: {} }, /unknown key "covrage"/],
    [{ coverage: { lcovPath: 'x' } }, /unknown key "coverage.lcovPath"/],
    [{ coverage: { tolerance: '0.1' } }, /"coverage.tolerance" must be a number/],
    [{ coverage: { tolerance: Infinity } }, /finite number/],
    [{ patchCoverage: { mode: 'maybe' } }, /"patchCoverage.mode" must be "warn" or "block"/],
    [{ baseline: { loosening: 'never' } }, /"baseline.loosening" must be "warn" or "block"/],
    [{ eslint: { args: 'src' } }, /"eslint.args" must be an array of strings/],
    [{ eslint: { qualityRules: { complexity: 'high' } } }, /must be a number or true/],
    [{ exclude: [1] }, /array of strings/],
  ];
  for (const [input, message] of bad) {
    assert.throws(() => resolveConfig(input), (error: unknown) => error instanceof ConfigError && message.test(error.message), JSON.stringify(input));
  }
});

test('every mode in the config accepts only "warn" and "block"', () => {
  for (const [section, key] of [['tests', 'only'], ['tests', 'skipped'], ['tests', 'changed'], ['typeEscapes', 'mode'], ['lockfile', 'mode'], ['size', 'mode'], ['duplication', 'mode']] as const) {
    assert.throws(() => resolveConfig({ [section]: { [key]: 'off' } }), new RegExp(`"${section}.${key}" must be "warn" or "block"`));
  }
});

test('a 0.2 config still loads, and retired keys get a note', () => {
  const notes: string[] = [];
  const config = resolveConfig({ duplication: { minLines: 12, minTokens: 100, tolerance: 0.1 }, eslint: { qualityRules: { complexity: 20, 'max-depth': 4 } } }, notes);
  assert.deepEqual(config.duplication, { mode: 'warn', minLines: 12, minTokens: 100 });
  assert.deepEqual(config.eslint.qualityRules, { complexity: 20, 'max-depth': 4 });
  assert.deepEqual(notes, ['`duplication.tolerance` in the config is ignored: the percentage of duplicated code is no longer compared. Remove it.']);
});

test('configDifferences lists every setting that changed, was added or was removed', () => {
  const proposed = resolveConfig({ size: { maxLines: 9999 }, eslint: { qualityRules: { complexity: 20, 'max-depth': 4 } }, exclude: ['src/**'] });
  assert.deepEqual(configDifferences(DEFAULT_CONFIG, DEFAULT_CONFIG), []);
  assert.deepEqual(configDifferences(DEFAULT_CONFIG, proposed), [
    'eslint.qualityRules.max-lines-per-function: 50 -> not set',
    'eslint.qualityRules.max-params: 3 -> not set',
    'size.maxLines: 400 -> 9999',
    `exclude: ${JSON.stringify(DEFAULT_CONFIG.exclude)} -> ["src/**"]`,
    'eslint.qualityRules.max-depth: not set -> 4',
  ]);
});

test('parseConfig uses the defaults without a file, names the file it cannot parse and honours QG_ESLINT_COMMAND', () => {
  const previous = process.env.QG_ESLINT_COMMAND;
  process.env.QG_ESLINT_COMMAND = 'bunx eslint';
  try {
    const config = parseConfig(null, 'quality-gate.config.json');
    assert.equal(config.eslint.command, 'bunx eslint');
    assert.equal(config.size.maxLines, 400);
    assert.equal(parseConfig('\uFEFF{ "size": { "maxLines": 9 } }', 'x').size.maxLines, 9, 'a byte order mark is not content');
    assert.throws(() => parseConfig('{', 'quality-gate.config.json'), /quality-gate\.config\.json is not valid JSON/);
  } finally {
    if (previous === undefined) delete process.env.QG_ESLINT_COMMAND;
    else process.env.QG_ESLINT_COMMAND = previous;
  }
});
