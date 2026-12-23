/**
 * The commands in a throwaway repository, with the real ESLint: which config and baseline
 * judge a change, what `baseline` records, and what an adopter sees when starting or upgrading.
 */
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { createRepo, lcov } from './repo.mts';

const repo = createRepo();
after(() => repo.dispose());

const BASELINE = 'quality-gate.baseline.json';
const CONFIG = 'quality-gate.config.json';
/** A function with `count` branches: complexity `count + 1`. */
const tangled = (name: string, count: number): string =>
  `export function ${name}(n) {\n${Array.from({ length: count }, (_, index) => `  if (n === ${index}) return ${index};`).join('\n')}\n  return -1;\n}\n`;
const cover = (hit: number, more: Parameters<typeof lcov>[0] = {}): void => repo.write('coverage/lcov.info', lcov({ 'src/a.js': { lines: 1000, hit }, ...more }));
const readJson = (file: string) => JSON.parse(repo.read(file)) as Record<string, unknown> & { coverage: { lines: number; uncovered: number } };

repo.write('.gitignore', 'coverage/\nreports/\n');
repo.write('package.json', { type: 'module', dependencies: { express: '^5.0.0' } });
repo.write('eslint.config.js', 'export default [{ rules: {} }];\n');
repo.write('src/a.js', 'export const a = 1;\n');
repo.write('src/legacy.js', `/* eslint-disable complexity */\n${tangled('legacy', 25)}`);
cover(800);
repo.commit('code');

/** Commits on main, which is what the change is then compared with. */
function onMain(edit: () => void): void {
  repo.branch('next');
  edit();
  repo.commit('main');
  repo.git('branch', '--force', 'main', 'next');
  repo.branch('change');
}
beforeEach(() => {
  cover(800);
  repo.branch('change');
});

test('the change that adds the gate is judged by its own config and baseline', () => {
  const first = repo.gate('check');
  assert.equal(first.status, 0, first.output);
  assert.match(first.output, /Judged with the config and baseline of this change, because the base branch has none here\./);
  assert.match(first.output, /No quality-gate\.baseline\.json yet: nothing to compare\./);

  repo.write(CONFIG, { eslint: { qualityRules: { complexity: 30 } } });
  repo.write('.github/workflows/gate.yml', 'on: push\n');
  assert.equal(repo.gate('baseline').status, 0);
  const { status, output } = repo.gate('check');
  assert.equal(status, 0, output);
  assert.doesNotMatch(output, /changes how it is checked|### Regressions/);
  cover(700);
  assert.match(repo.gate('check').output, /- Lines coverage dropped from 80% to 70%/, 'the new baseline has to describe the code');
});

test('baseline is byte-identical when nothing changed, and holds a drop inside the tolerance', () => {
  onMain(() => assert.equal(repo.gate('baseline').status, 0));
  const before = repo.read(BASELINE);
  assert.deepEqual(readJson(BASELINE).ruleViolations, { 'src/legacy.js': { complexity: 1 } }, 'the comment does not hide it');
  assert.equal(repo.gate('baseline').status, 0);
  assert.equal(repo.read(BASELINE), before);
  cover(800, { 'src/b.js': { lines: 1, hit: 0 } }); // 79.92%
  assert.equal(repo.gate('baseline').status, 0);
  assert.deepEqual(readJson(BASELINE).coverage, { lines: 80, uncovered: 201 });
  const { status, output } = repo.gate('check');
  assert.equal(status, 0, output);
  assert.match(output, /Judged with the config and baseline of the base branch \([0-9a-f]{7}\)\./);
});

test('a loosened baseline is refused, then blocks, and warns only where the base branch says so', () => {
  cover(500);
  const refused = repo.gate('baseline');
  assert.equal(refused.status, 1);
  assert.match(refused.output, /Refusing to loosen/);
  assert.equal(repo.gate('baseline', '--allow-regression').status, 0);
  assert.equal(readJson(BASELINE).coverage.lines, 50);
  const blocked = repo.gate('check');
  assert.equal(blocked.status, 1, blocked.output);
  assert.match(blocked.output, /### Regressions\n\n- Baseline loosened: Lines coverage dropped from 80% to 50%.* needs someone's approval/);

  repo.git('restore', BASELINE);
  onMain(() => repo.write(CONFIG, { baseline: { loosening: 'warn' } }));
  assert.equal(repo.gate('baseline', '--allow-regression').status, 0);
  const warned = repo.gate('check');
  assert.equal(warned.status, 0, warned.output);
  assert.match(warned.output, /### Warnings\n\n- Baseline loosened: Lines coverage dropped from 80% to 50%/);
  assert.match(warned.output, /accepts worse numbers than the one on the base branch/);
  repo.git('restore', BASELINE);
  onMain(() => repo.remove(CONFIG));
});

test('deleting covered code is not a regression, and is recorded without asking for an exception', () => {
  repo.write('coverage/lcov.info', lcov({ 'src/a.js': { lines: 500, hit: 300 } }));
  assert.equal(repo.gate('baseline').status, 0);
  assert.deepEqual(readJson(BASELINE).coverage, { lines: 60, uncovered: 200 });
  const { status, output } = repo.gate('check');
  assert.equal(status, 0, output);
  assert.match(output, /\| Lines coverage \| 80% \| 60% \| -20% \|\n\| Uncovered lines \| 200 \| 200 \| — \|/);
  assert.doesNotMatch(output, /changes how it is checked/);
});

test('a stricter config passes once the baseline is written with it, for files the change does not touch too', () => {
  repo.write(CONFIG, { eslint: { qualityRules: { complexity: 2 } } });
  onMain(() => repo.write('src/a.js', tangled('two', 2)));
  repo.write(CONFIG, { eslint: { qualityRules: { complexity: 2 } } });
  const stale = repo.gate('check');
  assert.equal(stale.status, 1, stale.output);
  assert.match(stale.output, /- `quality-gate\.baseline\.json` does not describe the code of this change \(complexity violations in `src\/a\.js`: 0 recorded, 1 in the code\)\. Run `baseline`/);
  assert.equal(repo.gate('baseline').status, 0);
  const { status, output } = repo.gate('check');
  assert.equal(status, 0, output);
  assert.match(output, /`eslint\.qualityRules\.complexity: 20 -> 2` \(applies after the merge\)/);
  repo.git('restore', BASELINE);
  onMain(() => repo.write('src/a.js', 'export const a = 1;\n'));
});

test('a pull request is compared with the branch it targets, and fails when that branch was not fetched', () => {
  repo.write('src/a.js', tangled('worse', 25));
  const missing = repo.pullRequest('main', 'check');
  assert.equal(missing.status, 2, missing.output);
  assert.match(missing.output, /no merge base with origin\/main: fetch it with its history/);
  repo.git('update-ref', 'refs/remotes/origin/release', 'main');
  const { status, output } = repo.pullRequest('release', 'check');
  assert.equal(status, 1, output);
  assert.match(output, /Judged with the config and baseline of the base branch \([0-9a-f]{7}\)[^]*- complexity \(limit 20\) violations went from 1 to 2: `src\/a\.js:1`/);
  repo.git('update-ref', '-d', 'refs/remotes/origin/release');
});

test('the coverage report may move in the change that says where it is', () => {
  repo.write(CONFIG, { coverage: { lcov: 'out/lcov.info' } });
  repo.write('out/lcov.info', repo.read('coverage/lcov.info'));
  repo.remove('coverage/lcov.info');
  const { status, output } = repo.gate('check');
  assert.equal(status, 0, output);
  assert.match(output, /`coverage\.lcov: "coverage\/lcov\.info" -> "out\/lcov\.info"`/);
});

test('without the base branch: an error when it was asked for, a local run otherwise', () => {
  const missing = repo.gate('check', '--base', 'origin/nope');
  assert.equal(missing.status, 2);
  assert.match(missing.output, /no merge base with origin\/nope: fetch it with its history/);
  const local = repo.gate('check', '--base', '');
  assert.equal(local.status, 0, local.output);
  assert.match(local.output, /Judged with the config and baseline in this working tree \(origin\/main was not found/);
  assert.match(local.output, /Patch coverage: skipped \(the base branch was not found\)/);
});

test('a run that analysed nothing is an error, not a pass', () => {
  const error = (pattern: RegExp): void => {
    const { status, output } = repo.gate('check');
    assert.equal(status, 2, output);
    assert.match(output, pattern);
  };
  repo.write('coverage/lcov.info', '');
  error(/coverage\/lcov\.info lists no file/);
  repo.remove('coverage/lcov.info');
  error(/coverage report not found/);
  cover(800);
  repo.write('eslint.config.js', "export default [{ ignores: ['**'] }];\n");
  error(/nothing was analysed: ESLint linted none of the \d source files/);
  repo.git('restore', 'eslint.config.js');
  repo.write(BASELINE, '<<<<<<< HEAD\n');
  error(/quality-gate\.baseline\.json is not a JSON object/);
  assert.equal(repo.gate('baseline').status, 0, 'baseline can replace a file with conflict markers');
});

test('a config without a baseline on the base branch, and rules there that cannot be read', () => {
  onMain(() => {
    repo.remove(BASELINE);
    repo.write(CONFIG, { size: { maxLines: 10 } });
  });
  repo.write(CONFIG, { size: { maxLines: 20 }, exclude: ['src/legacy.js'] });
  assert.equal(repo.gate('baseline').status, 0);
  assert.deepEqual([readJson(BASELINE).oversized, readJson(BASELINE).ruleViolations], [{}, {}]);
  const first = repo.gate('check');
  assert.equal(first.status, 0, first.output);
  assert.match(first.output, /Judged with the config of the base branch \([0-9a-f]{7}\) and the baseline of this change\./);
  assert.match(first.output, /size\.maxLines: 10 -> 20/);

  onMain(() => {
    repo.write(CONFIG, '{ broken');
    repo.write(BASELINE, { schemaVersion: 9 });
  });
  repo.write(CONFIG, {});
  assert.equal(repo.gate('baseline').status, 0);
  const repaired = repo.gate('check');
  assert.equal(repaired.status, 0, repaired.output);
  assert.match(repaired.output, /- The config on the base branch cannot be read, so the one in this change was used: .* is not valid JSON/);
  assert.match(repaired.output, /- The baseline on the base branch cannot be read, .* schemaVersion 9/);
  repo.commit('repaired');
  repo.git('branch', '--force', 'main', 'change');
});

test('hiding a file the baseline knows from ESLint is reported even when the file does not change', () => {
  repo.write('eslint.config.js', "export default [{ ignores: ['src/legacy.js'] }];\n");
  const { output } = repo.gate('check');
  assert.match(output, /- 1 source file was not linted .*: `src\/legacy\.js`\./);
  assert.doesNotMatch(output, /violations decreased/);
});

test('what the change adds is warned about, or blocks when the base branch says so', () => {
  const change = (): void => {
    repo.write('package.json', { type: 'module', dependencies: { express: '^5.1.0', 'left-pad': '^1.3.0' }, devDependencies: { tsx: '^4.0.0' } });
    repo.write('src/idle.js', 'export const idle = 3;\n');
    repo.write('src/unseen.js', 'export const unseen = 4;\n');
    repo.write('src/a.test.js', "it.only('a');\nit.skip('b');\n");
    cover(800, { 'src/idle.js': { lines: 1, hit: 0 } });
  };
  change();
  const unseen = '1 changed file is missing from the coverage report, so the new lines were not measured: `src/unseen.js`';
  const untested = '1 new file has no line covered by a test: `src/idle.js`';
  const dependency = '1 new dependency in `package.json`: `left-pad@^1.3.0` (dependencies). Confirm each one is needed and is the package you meant';
  const { status, output } = repo.gate('check');
  assert.equal(status, 1, output);
  assert.match(output, /### Regressions\n\n- Focused tests, .*: `src\/a\.test\.js:1`\. Remove the `\.only`\n\n/);
  for (const text of [unseen, untested, dependency, 'Tests skipped by this change: `src/a.test.js:2`.']) assert.ok(output.includes(`\n- ${text}`), output);
  assert.match(output, /Changed lines no test runs:\n\n- `src\/idle\.js:1`/);
  const report = repo.report();
  assert.deepEqual(report.untestedFiles, ['src/idle.js']);
  assert.deepEqual(report.newDependencies, [{ name: 'left-pad', version: '^1.3.0', section: 'dependencies', was: null }]);

  const off = { enabled: false };
  onMain(() => repo.write(CONFIG, { untestedFiles: { mode: 'block' }, newDependencies: { mode: 'block', sections: ['devDependencies'] }, tests: off, patchCoverage: off }));
  change();
  const blocked = repo.gate('check');
  assert.equal(blocked.status, 1, blocked.output);
  assert.ok(blocked.output.includes(`### Regressions\n\n- ${untested}\n- 1 new dependency in \`package.json\`: \`tsx@^4.0.0\` (devDependencies).`), blocked.output);
  assert.doesNotMatch(blocked.output, /### Warnings|Patch coverage|Changed lines/);
  onMain(() => repo.remove(CONFIG));
});

test('low patch coverage names the lines, and a tampered lockfile blocks', () => {
  const lock = (resolved: string): object => ({ lockfileVersion: 3, packages: { 'node_modules/ms': { version: '2.0.0', resolved } } });
  onMain(() => {
    repo.write('package-lock.json', lock('https://registry.npmjs.org/ms/-/ms-2.0.0.tgz'));
    repo.write(CONFIG, { exclude: ['fixtures/**'] });
  });
  repo.write('fixtures/package-lock.json', lock('https://registry.npmjs.org/evil/-/evil-2.0.0.tgz'));
  repo.write('package-lock.json', lock('https://registry.npmjs.org/evil/-/evil-2.0.0.tgz'));
  repo.write('src/new.js', Array.from({ length: 30 }, (_, index) => `export const v${index} = ${index};`).join('\n'));
  cover(800, { 'src/new.js': { lines: 30, hit: 20 } });
  const { status, output } = repo.gate('check');
  assert.equal(status, 1, output);
  assert.match(output, /- `package-lock\.json`: the download is not the package it is listed under: `ms` <- https:\/\/registry\.npmjs\.org\/evil/);
  assert.match(output, /- Patch coverage 66\.67% is below the minimum of 80% \(20 of 30 changed lines covered\)\. No test runs `src\/new\.js:21-30`/);
  assert.doesNotMatch(output, /fixtures/);
  onMain(() => repo.remove(CONFIG));
});

test('a package.json that only Bun can read is said not to have been compared', () => {
  repo.git('mv', 'eslint.config.js', 'eslint.config.mjs');
  repo.write('package.json', '{ "type": "module", /* a comment */ "dependencies": {} }');
  assert.match(repo.gate('check').output, /- `package\.json` cannot be parsed, so its dependencies were not compared/);
});

test('type escapes warn', () => {
  repo.write('src/a.js', '// @ts-ignore\nexport const a = 1;\n');
  const { status, output } = repo.gate('check');
  assert.equal(status, 0, output);
  assert.match(output, /- Type escapes \(.*\) went from 0 to 1 in the changed files: `src\/a\.js:1`\. Write the real type/);
});

test('in a package of a monorepo the root workflow still counts, and files elsewhere do not', () => {
  onMain(() => {
    repo.write('packages/api/src/a.js', 'export const a = 1;\n');
    repo.write('packages/api/coverage/lcov.info', lcov({ 'src/a.js': { lines: 10, hit: 8 } }));
    assert.equal(repo.gateIn('packages/api', 'baseline').status, 0);
  });
  repo.write('.github/workflows/ci.yml', 'on: push\n');
  repo.write('packages/api/src/a.js', tangled('worse', 25));
  repo.write('packages/web/b.js', tangled('elsewhere', 25));
  const { status, output } = repo.gateIn('packages/api', 'check');
  assert.equal(status, 1, output);
  assert.match(output, /> - `\.github\/workflows\/ci\.yml`/);
  assert.match(output, /- complexity \(limit 20\) violations went from 0 to 1: `src\/a\.js:1` \(0 -> 1\)/);
});

test('upgrading from 0.2: the pull request asks for the baseline to be rewritten, and then passes', () => {
  const old = {
    schemaVersion: 1,
    tool: 'node-quality-gate 0.2.0',
    coverage: { lines: 80, functions: 70, branches: 60 },
    duplication: { percentage: 1, fragments: 0 },
    violations: { qualityRules: 1, oversizedFiles: 0 },
    oversized: {},
    ruleViolations: { 'src/a.js': { 'max-depth': 1 } }, // src/legacy.js was silenced, so 0.2 never saw it
  };
  onMain(() => {
    repo.write(BASELINE, old);
    repo.write(CONFIG, { duplication: { minLines: 10, minTokens: 100, tolerance: 0.1 }, eslint: { qualityRules: { complexity: 20, 'max-depth': 4 } }, baseline: { loosening: 'warn' } });
  });
  repo.write('.github/workflows/gate.yml', 'on: push\n');
  const upgraded = repo.gate('check');
  assert.equal(upgraded.status, 1, upgraded.output);
  assert.match(upgraded.output, /### Notes\n\n- `duplication\.tolerance` in the config is ignored/);
  assert.match(upgraded.output, /### Regressions\n\n- `quality-gate\.baseline\.json` does not describe the code of this change \(it was written by an earlier version of the gate; complexity violations in `src\/legacy\.js`: 0 recorded, 1 in the code\)/);
  assert.doesNotMatch(upgraded.output, /### Warnings/);

  repo.write(CONFIG, {});
  assert.equal(repo.gate('baseline').status, 0);
  assert.equal(readJson(BASELINE).schemaVersion, 2);
  const migrated = repo.gate('check');
  assert.equal(migrated.status, 0, migrated.output);
  assert.match(migrated.output, /`baseline\.loosening: "warn" -> "block"` \(applies after the merge\)/);
  assert.doesNotMatch(migrated.output, /### (Regressions|Notes)|accepts worse numbers/);

  repo.commit('upgrade');
  repo.git('switch', '--quiet', 'main');
  repo.git('merge', '--quiet', '--ff-only', 'change');
  const merged = repo.gate('check');
  assert.equal(merged.status, 0, merged.output);
  assert.match(merged.output, /\| `complexity` violations \| 1 \| 1 \| — \|/);
  repo.branch('change');
  repo.write('src/legacy.js', `${repo.read('src/legacy.js')}// a note\n`);
  assert.equal(repo.gate('check').status, 0, 'the next pull request may touch what a comment used to hide');
});

test('doctor names what is missing, and misuse is a usage error', () => {
  const healthy = repo.gate('doctor');
  assert.equal(healthy.status, 0, healthy.output);
  assert.match(healthy.output, /ok {3}Git base ref: main \(its config and baseline judge the change\)/);
  const broken = repo.gate('doctor', '--base', 'origin/nope');
  assert.equal(broken.status, 2);
  assert.match(broken.output, /FAIL Git base ref: origin\/nope not found/);
  assert.match(repo.gate('frobnicate').output, /unknown command "frobnicate" \(use check, baseline, doctor or upgrade\)/);
  const malformed = repo.gate('upgrade', '--to', 'latest');
  assert.equal(malformed.status, 2);
  assert.match(malformed.output, /quality-gate: "latest" is not a version/);
});
