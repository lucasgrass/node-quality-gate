/**
 * Ways to make the gate pass without improving the code, each one as a pull request against a
 * repository that already uses the gate, with the real ESLint. The seven numbered ones passed
 * in 0.2.0 and carry the same bad change; what differs is how it is hidden. The others were
 * found by reviewing 0.3.0.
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
const REGRESSION = /### Regressions\n\n- complexity \(limit 20\) violations went from 0 to 1: `src\/app\.js:4` \(0 -> 1\)/;

repo.write('.gitignore', 'coverage/\nreports/\n');
repo.write('package.json', { type: 'module', dependencies: { debug: '^4.0.0', lib: 'me/lib' } });
repo.write('eslint.config.js', 'export default [{ rules: {} }];\n');
repo.write('src/app.js', GOOD);
repo.write('src/other.js', 'export const other = 1;\n');
repo.write('coverage/lcov.info', lcov({ 'src/app.js': { lines: 40, hit: 40 }, 'src/other.js': { lines: 1, hit: 1 } }));
repo.write('quality-gate.config.json', {});
const NPM = 'https://registry.npmjs.org';
const LOCK = {
  '': { dependencies: { debug: '^4.0.0', lib: 'me/lib' } as Record<string, string> },
  'node_modules/debug': { version: '4.4.3', resolved: `${NPM}/debug/-/debug-4.4.3.tgz`, integrity: 'sha512-debug', dependencies: { ms: '^2.1.3' } },
  'node_modules/lib': { version: '1.0.0', resolved: 'git+ssh://git@github.com/me/lib.git#abc' },
  'node_modules/ms': { version: '2.1.3', resolved: `${NPM}/ms/-/ms-2.1.3.tgz`, integrity: 'sha512-ms' },
};
const lockfile = (packages: object): object => ({ lockfileVersion: 3, packages: { ...LOCK, ...packages } });
repo.write('package-lock.json', lockfile({}));
repo.write('src/app.test.js', "test('sign', () => {\n  expect(sign(-3)).toBe(-1);\n});\n");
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
  assert.match(output, /❌ 1 regression\n/, 'and not a second time as something the baseline lacks');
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
  ['3: a higher limit in the config', { eslint: { qualityRules: { complexity: 100 } } }, /`eslint\.qualityRules\.complexity: 20 -> 100` \(applies after the merge\)/],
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
  assert.match(output, /### Warnings\n\n- 1 source file was not linted .*: `src\/app\.js`\./);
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
  assert.match(output, /- `quality-gate\.baseline\.json` was removed in this change/);
});

test('a baseline padded by hand is a loosening even when the code is fine', () => {
  const baseline = JSON.parse(repo.read('quality-gate.baseline.json')) as Record<string, unknown>;
  repo.write('quality-gate.baseline.json', { ...baseline, ruleViolations: { 'src/app.js': { complexity: 5 } } });
  repo.commit('change');
  const { status, output } = repo.gate('check');
  assert.equal(status, 1, output);
  assert.match(output, /- Baseline loosened: `quality-gate\.baseline\.json` allows more than this change needs \(complexity violations in `src\/app\.js`: 5 recorded, 0 on the base branch and 0 in the code\)/);
});

test('moving a file to a folder ESLint ignores does not make its violations go away quietly', () => {
  repo.write('eslint.config.js', "export default [{ ignores: ['src/generated/**'] }, { rules: {} }];\n");
  repo.write('src/generated/app.js', GOOD);
  repo.remove('src/app.js');
  assert.match(check().output, /- 1 source file was not linted .*: `src\/generated\/app\.js`\./);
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

test('where loosening only warns, a check this change relaxes in its own config still blocks what is not recorded', () => {
  repo.write('quality-gate.config.json', { baseline: { loosening: 'warn' } });
  repo.commit('lenient');
  repo.git('branch', '--force', 'main', 'change');
  repo.branch('change');
  repo.write('src/app.js', GOOD + BAD);
  repo.write('quality-gate.config.json', { baseline: { loosening: 'warn' }, eslint: { warnOnly: ['complexity'] } });
  repo.commit('change'); // the baseline stays as it was
  const { status, output } = repo.gate('check');
  assert.equal(status, 1, output);
  assert.match(output, REGRESSION);
  assert.doesNotMatch(output, /Baseline loosened/);
});

const OTHER = { name: 'mime-types', version: '2.1.35' };
const DOWNLOAD = { resolved: `${NPM}/mime-types/-/mime-types-2.1.35.tgz` };
/** One file edited, and `npm ci` installs something else as `ms`. */
const LOCKFILES: Array<[string, object]> = [
  ['another name without an address', { 'node_modules/ms': OTHER }],
  ['an alias only the lockfile asks for', { '': { dependencies: { debug: '^4.0.0', ms: 'npm:mime-types@2.1.35' } }, 'node_modules/ms': { ...OTHER, ...DOWNLOAD } }],
  ['an address only the lockfile asks for', { '': { dependencies: { debug: '^4.0.0', ms: 'https://other.example/ms.tgz' } }, 'node_modules/ms': { version: '2.1.3', resolved: 'https://other.example/ms.tgz' } }],
  ['a link to another package', { 'node_modules/ms': { resolved: 'node_modules/mime-types', link: true }, 'node_modules/mime-types': { version: '2.1.35', ...DOWNLOAD } }],
  ['the dependency list of a package that did not change', { 'node_modules/debug': { ...LOCK['node_modules/debug'], dependencies: { ms: 'npm:mime-types@2.1.35' } }, 'node_modules/ms': { ...OTHER, ...DOWNLOAD } }],
  ['the download of another version', { 'node_modules/ms': { version: '2.1.4', resolved: `${NPM}/ms/-/ms-2.0.0.tgz` } }],
  ['another checksum for the same download', { 'node_modules/ms': { ...LOCK['node_modules/ms'], integrity: 'sha512-other' } }],
  ['a new package from a host only used for git', { 'node_modules/qs': { version: '6.0.0', resolved: 'https://github.com/evil/qs/releases/download/v6/qs-6.0.0.tgz' } }],
];
for (const [name, packages] of LOCKFILES) {
  test(`lockfile: ${name}`, () => {
    repo.write('package-lock.json', lockfile(packages));
    const { status, output } = check();
    assert.equal(status, 1, output);
    assert.match(output, /### Regressions\n\n- `package-lock\.json`: /);
  });
}

const FOCUSED: Array<[string, string, string]> = [
  ['a regex that looks like the start of a comment', 'src/app.test.js', "const trim = (u) => u.replace(/\\/*$/, '');\ntest.only('a', run);\n"],
  ['a template inside a template', 'src/app.test.js', "const link = `\n  <a href=\"${ssl ? `https://${host}` : '#'}\">x</a>\n`;\ntest.only('a', run);\n"],
  ['a regex with a backtick', 'src/app.test.js', "const tick = /`/;\ntest.only('a', run);\n"],
  ['a comment that ends in a carriage return', 'src/app.test.js', "\n// note\rtest.only('a', run);\n"],
  ['a file name git quotes', 'src/b"c\\d.test.js', "\ntest.only('a', run);\n"],
  ['a file name only node --test knows', 'src/app-test.js', "\ntest.only('a', run);\n"],
];
for (const [name, file, content] of FOCUSED) {
  test(`.only behind ${name}`, () => {
    repo.write(file, content);
    const { status, output } = check();
    assert.equal(status, 1, output);
    const line = content.split('\n').findIndex((text) => text.includes('.only')) + 1;
    assert.ok(output.includes(`Focused tests, which keep every other test from running: \`${file}:${line}\``), output);
  });
}

test('an existing test commented out, whatever the kind of comment', () => {
  repo.write('src/app.test.js', `/*\n${repo.read('src/app.test.js')}*/\n`);
  assert.match(check().output, /### Warnings\n\n- Existing tests lost lines: `src\/app\.test\.js` \(2 lines\)/);
});

test('a known dependency pointed at another package', () => {
  repo.write('package.json', { type: 'module', dependencies: { debug: 'npm:evil@^4.0.0', lib: 'evil/lib#abc' } });
  const { output } = check();
  assert.match(output, /- 2 dependencies in `package\.json` now come from another place: `debug@npm:evil@\^4\.0\.0` \(dependencies, was `\^4\.0\.0`\), `lib@evil\/lib#abc` \(dependencies, was `me\/lib`\)/);
});

test('moving the package to a folder starts its rules over, and says so', () => {
  repo.write('.github/workflows/gate.yml', 'on: push\n');
  repo.merge();
  repo.write('app/.keep', '');
  for (const file of ['src', 'eslint.config.js', 'package.json', 'quality-gate.config.json', 'quality-gate.baseline.json']) repo.git('mv', file, `app/${file}`);
  repo.write('.github/workflows/gate.yml', 'on: push\ndefaults: { run: { working-directory: app } }\n');
  repo.write('.github/workflows/new.yml', 'on: push\n');
  repo.write('app/coverage/lcov.info', repo.read('coverage/lcov.info'));
  const { output } = repo.gateIn('app', 'check');
  assert.match(output, /Judged with the config and baseline of this change, because the base branch has none here/);
  assert.match(output, /changes how it is checked[^]*> - `\.github\/workflows\/gate\.yml`\n[^]*> - `quality-gate\.baseline\.json`\n/);
  assert.doesNotMatch(output, /new\.yml/, 'what the change adds had nothing to weaken');
});
