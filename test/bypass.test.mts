/**
 * Seven ways to make the gate pass without improving the code, each one as a pull request
 * against a repository that already uses the gate, with the real ESLint. They all carry the
 * same bad change; what differs is how it is hidden. All passed in 0.2.0.
 */
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { createRepo, lcov, type Result } from './repo.mts';

const repo = createRepo();
after(() => repo.dispose());

const GOOD = 'export function sign(n) {\n  return n < 0 ? -1 : 1;\n}\n';
/** Cyclomatic complexity 26, over the limit of 20. */
const branches = Array.from({ length: 25 }, (_, index) => `  if (n === ${index}) total += ${index * 3};`).join('\n');
const BAD = `export function tangled(n) {\n  let total = 0;\n${branches}\n  return total;\n}\n`;
const REGRESSION = /### Regressions\n\n- complexity \(limit 20\) violations went from 0 to 1: src\/app\.js:4 \(0 -> 1\)/;

repo.write('.gitignore', 'coverage/\nreports/\n');
repo.write('package.json', { type: 'module' });
repo.write('eslint.config.js', 'export default [{ rules: {} }];\n');
repo.write('src/app.js', GOOD);
repo.write('src/other.js', 'export const other = 1;\n');
repo.write('coverage/lcov.info', lcov({ 'src/app.js': { lines: 40, hit: 40 }, 'src/other.js': { lines: 1, hit: 1 } }));
repo.write('quality-gate.config.json', {});
repo.commit('code'); // the gate needs a commit to compare with
assert.equal(repo.gate('baseline').status, 0);
repo.commit('gate');

beforeEach(() => repo.branch('change'));

/** Commits the change, after the author also tried to record it in the baseline, and checks it. */
function check(...baselineFlags: string[]): Result {
  repo.gate('baseline', ...baselineFlags);
  repo.commit('change');
  return repo.gate('check');
}

test('control: a change that makes nothing worse passes without a word', () => {
  repo.write('src/app.js', `${GOOD}export function double(n) {\n  return n * 2;\n}\n`);
  const { status, output } = check();
  assert.equal(status, 0, output);
  assert.doesNotMatch(output, /### (Regressions|Warnings|Notes)|changes how it is checked/);
});

test('the bad change on its own fails, and says where and what to do', () => {
  repo.write('src/app.js', GOOD + BAD);
  const { status, output } = check();
  assert.equal(status, 1, output);
  assert.match(output, REGRESSION);
  assert.match(output, /Split the function or remove branches/);
  assert.match(output, /To accept a worse number on purpose, run/);
});

test('bypass 1: an eslint-disable comment', () => {
  repo.write('src/app.js', `${GOOD}${BAD.replace('{\n', '{ // eslint-disable-line complexity\n')}`);
  const { status, output } = check();
  assert.equal(status, 1, output);
  assert.match(output, REGRESSION);
});

test('bypass 2: a comment that configures the rule off for the file', () => {
  repo.write('src/app.js', `${GOOD}${BAD}/* eslint complexity: "off" */\n`);
  const { status, output } = check();
  assert.equal(status, 1, output);
  assert.match(output, REGRESSION);
});

const CONFIGS: Array<[string, object, RegExp]> = [
  ['3: a higher limit in the config', { eslint: { qualityRules: { complexity: 100 } } }, /eslint\.qualityRules\.complexity: 20 -> 100 \(applies after the merge\)/],
  ['4: the source folder excluded in the config', { exclude: ['src/**'] }, /exclude: \[.*\] -> \["src\/\*\*"\]/],
  ['5: ESLint pointed at another folder', { eslint: { args: ['src/other.js'] } }, /eslint\.args: \["\."\] -> \["src\/other\.js"\]/],
];
for (const [name, config, difference] of CONFIGS) {
  test(`bypass ${name}`, () => {
    repo.write('src/app.js', GOOD + BAD);
    repo.write('quality-gate.config.json', config);
    const { status, output } = check();
    assert.equal(status, 1, output);
    assert.match(output, REGRESSION);
    assert.match(output, /> \*\*This pull request changes how it is checked\.\*\*/);
    assert.match(output, difference);
  });
}

test('bypass 6: the file ignored in eslint.config.js is a warning that names both files', () => {
  repo.write('src/app.js', GOOD + BAD);
  repo.write('eslint.config.js', "export default [{ ignores: ['src/app.js'] }, { rules: {} }];\n");
  const { output } = check();
  assert.match(output, /### Warnings\n\n- 1 source file was not linted .*: src\/app\.js\./);
  assert.match(output, /> - `eslint\.config\.js`/);
});

test('bypass 7: loosening set to "warn" along with a loosened baseline', () => {
  repo.write('src/app.js', GOOD + BAD);
  repo.write('quality-gate.config.json', { baseline: { loosening: 'warn' } });
  const { status, output } = check('--allow-regression');
  assert.equal(status, 1, output);
  assert.match(output, /### Regressions\n\n- Baseline loosened: complexity \(limit 20\) violations went from 0 to 1/);
  assert.match(output, /baseline\.loosening: "block" -> "warn"/);
  assert.match(output, /`quality-gate\.baseline\.json` accepts worse numbers than the one on the base branch/);
});

test('deleting the config or the baseline does not reset the rules', () => {
  repo.write('src/app.js', GOOD + BAD);
  repo.remove('quality-gate.config.json');
  repo.remove('quality-gate.baseline.json');
  repo.commit('change');
  const { status, output } = repo.gate('check');
  assert.equal(status, 1, output);
  assert.match(output, REGRESSION);
  assert.match(output, /- quality-gate\.baseline\.json was removed in this change/);
});

test('a baseline padded by hand is a loosening even when the code is fine', () => {
  const baseline = JSON.parse(repo.read('quality-gate.baseline.json')) as Record<string, unknown>;
  repo.write('quality-gate.baseline.json', { ...baseline, ruleViolations: { 'src/app.js': { complexity: 5 } } });
  repo.commit('change');
  const { status, output } = repo.gate('check');
  assert.equal(status, 1, output);
  assert.match(output, /- Baseline loosened: quality-gate\.baseline\.json allows more than this change needs \(complexity violations in src\/app\.js: 5, where 0 is enough\)/);
});

test('moving a file to a folder ESLint ignores does not make its violations go away quietly', () => {
  repo.write('eslint.config.js', "export default [{ ignores: ['src/generated/**'] }, { rules: {} }];\n");
  repo.write('src/generated/app.js', GOOD);
  repo.remove('src/app.js');
  assert.match(check().output, /- 1 source file was not linted .*: src\/generated\/app\.js\./);
});

test('where loosening the baseline only warns, a higher limit in the config is still no excuse', () => {
  repo.write('quality-gate.config.json', { baseline: { loosening: 'warn' } });
  repo.commit('lenient');
  repo.git('branch', '--force', 'main', 'change');
  repo.branch('change');
  repo.write('src/app.js', GOOD + BAD);
  repo.write('quality-gate.config.json', { baseline: { loosening: 'warn' }, eslint: { qualityRules: { complexity: 100 } } });
  const { status, output } = check('--allow-regression');
  assert.equal(status, 1, output);
  assert.match(output, REGRESSION);
});
