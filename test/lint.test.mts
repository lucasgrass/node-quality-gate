import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from '../template/scripts/quality-gate/config.mts';
import { createRepo } from './repo.mts';
import {
  countLines,
  countViolations,
  eslintArgs,
  excluder,
  globToRegExp,
  oversizedFiles,
  parseEslintJson,
  readSources,
  type LintMessage,
} from '../template/scripts/quality-gate/lint.mts';

test('globToRegExp supports **, * and ? on POSIX paths', () => {
  const cases: Array<[string, string, boolean]> = [
    ['**/*.test.*', 'a.test.ts', true],
    ['**/*.test.*', 'src/x/a.test.tsx', true],
    ['**/*.test.*', 'src/test.ts', false],
    ['**/__snapshots__/**', 'src/__snapshots__/a.snap', true],
    ['dist/**', 'dist/a.js', true],
    ['dist/**', 'src/dist/a.js', false],
    ['*.js', 'a.js', true],
    ['*.js', 'src/a.js', false],
    ['src/?.ts', 'src/a.ts', true],
    ['src/?.ts', 'src/ab.ts', false],
    ['src/(x).ts', 'src/(x).ts', true],
  ];
  for (const [glob, path, expected] of cases) {
    assert.equal(globToRegExp(glob).test(path), expected, `${glob} vs ${path}`);
  }
  const excluded = excluder(DEFAULT_CONFIG.exclude);
  assert.equal(excluded('src/a.test.ts'), true);
  assert.equal(excluded('src/a.ts'), false);
});

test('parseEslintJson lists the linted files, without the ones it could not parse, and messages with a rule', () => {
  const json = JSON.stringify([
    {
      filePath: '/repo/src/a.ts',
      messages: [
        { ruleId: 'max-depth', severity: 1, line: 3 },
        { ruleId: null, severity: 1, message: 'File ignored by default' },
        { ruleId: 'complexity', severity: 2, line: 12 },
      ],
      suppressedMessages: [{ ruleId: 'max-depth', severity: 1, suppressions: [{ kind: 'file' }] }],
    },
    { filePath: '/repo/src/clean.ts', messages: [] },
    { filePath: '/repo/src/broken.ts', messages: [{ ruleId: null, fatal: true, severity: 2, message: 'Parsing error' }] },
  ]);
  assert.deepEqual(parseEslintJson(json, '/repo'), {
    files: ['src/a.ts', 'src/clean.ts'],
    messages: [
      { file: 'src/a.ts', rule: 'max-depth', line: 3 },
      { file: 'src/a.ts', rule: 'complexity', line: 12 },
    ],
  });
});

test('countViolations counts quality rules per file and rule, sorted, in the source files only', () => {
  const at = (file: string, rule: string, line: number): LintMessage => ({ file, rule, line });
  const messages = [
    at('src/b.ts', 'max-depth', 1),
    at('src/a.ts', 'max-params', 2),
    at('src/a.ts', 'complexity', 3),
    at('src/a.ts', 'complexity', 9),
    at('src/a.ts', 'no-unused-vars', 4),
    at('src/a.test.ts', 'complexity', 5),
  ];
  const result = countViolations(messages, ['complexity', 'max-depth', 'max-params'], new Set(['src/a.ts', 'src/b.ts']));
  assert.deepEqual(Object.keys(result.perFile), ['src/a.ts', 'src/b.ts']);
  assert.deepEqual(Object.keys(result.perFile['src/a.ts'] ?? {}), ['complexity', 'max-params']);
  assert.deepEqual(result.perFile['src/a.ts'], { complexity: 2, 'max-params': 1 });
  assert.deepEqual(result.lines['src/a.ts'], { 'max-params': [2], complexity: [3, 9] });
});

test('eslintArgs injects every quality rule as a warning and turns inline config off', () => {
  const args = eslintArgs(
    { command: 'npx eslint', args: ['src', 'test'], qualityRules: { complexity: 20, 'no-eval': true }, warnOnly: [] },
    'reports/eslint.json',
  );
  assert.deepEqual(args, [
    'src',
    'test',
    '--format',
    'json',
    '--output-file',
    'reports/eslint.json',
    '--no-warn-ignored',
    '--no-inline-config',
    '--no-error-on-unmatched-pattern',
    '--rule',
    'complexity: [1, 20]',
    '--rule',
    'no-eval: 1',
  ]);
});

test('countLines and oversizedFiles', () => {
  assert.equal(countLines(''), 0);
  assert.equal(countLines('a'), 1);
  assert.equal(countLines('a\n'), 1);
  assert.equal(countLines('a\nb'), 2);
  const sources = new Map([
    ['src/small.ts', 'a\nb\n'],
    ['src/long.ts', 'x\n'.repeat(5)],
    ['src/heavy.ts', `${'é'.repeat(10)}\n`],
  ]);
  assert.deepEqual(oversizedFiles(sources, { maxLines: 4, maxBytes: 15 }), {
    'src/heavy.ts': { lines: 1, bytes: 21 },
    'src/long.ts': { lines: 5, bytes: 10 },
  });
});

test('readSources takes the files from git, other kinds only when linted, and leaves vendored ones out', () => {
  const repo = createRepo();
  try {
    for (const file of ['src/a.ts', 'src/ignored-by-eslint.ts', 'src/App.vue', 'src/Other.vue', 'src/a.test.ts', '.yarn/releases/yarn.cjs', '.pnp.cjs', 'node_modules/a/index.js', 'out/a.js']) repo.write(file, 'x\n');
    repo.write('.gitignore', 'out/\n');
    const sources = readSources(new Set(['src/App.vue', '.pnp.cjs', 'out/a.js']), excluder(['**/*.test.*']), repo.dir);
    assert.deepEqual([...sources.keys()].sort(), ['src/App.vue', 'src/a.ts', 'src/ignored-by-eslint.ts']);
  } finally {
    repo.dispose();
  }
});
