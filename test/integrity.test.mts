import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { DEFAULT_CONFIG } from '../template/scripts/quality-gate/config.mts';
import { readChange, type Change } from '../template/scripts/quality-gate/diff.mts';
import { controlChanges, testChanges, typeEscapeGrowth, typeEscapes } from '../template/scripts/quality-gate/integrity.mts';
import { excluder } from '../template/scripts/quality-gate/lint.mts';
import { createRepo } from './repo.mts';

const isTest = excluder(DEFAULT_CONFIG.tests.files);
const excluded = excluder(DEFAULT_CONFIG.exclude);
const repo = createRepo();
after(() => repo.dispose());

const SUITE = `import { test } from 'vitest';
// adds
test('adds', () => {
  expect(add(1, 2)).toBe(3);
});
test('subtracts', () => {
  expect(sub(3, 2)).toBe(1);
});
`;
repo.write('src/math.test.ts', SUITE);
repo.write('src/other.test.ts', SUITE);
repo.write('src/math.ts', 'export const add = (a: number, b: any) => a + b;\n');
repo.write('src/api.ts', 'export const call = (x: any): any => x;\n');
repo.write('package.json', { scripts: { test: 'vitest run', lint: 'eslint .', build: 'tsc' }, dependencies: {} });
repo.write('eslint.config.js', 'export default [];\n');
repo.commit('base');

beforeEach(() => repo.branch('change'));

function change(): Change {
  repo.commit('change');
  const result = readChange('main', repo.dir);
  assert.ok(result);
  return result;
}

test('adding tests, moving them, renaming the file and formatting it are quiet', () => {
  const [head = '', ...rest] = SUITE.split('// adds\n');
  repo.write('src/other.test.ts', `${head}import { sub } from './math';\ntest('new', () => {\n  ok();\n});\n// reworded\n${rest.join('').replaceAll('  ', '    ')}`);
  repo.git('mv', 'src/math.test.ts', 'src/calc.test.ts');
  assert.deepEqual(testChanges(change(), isTest), { only: [], skipped: [], rewritten: [] });
});

test('lines an existing test lost, a deleted test and one renamed out of the suite are reported', () => {
  repo.write('src/math.test.ts', SUITE.replace('toBe(3)', 'toBeDefined()'));
  repo.git('mv', 'src/other.test.ts', 'src/other.old.ts');
  assert.deepEqual(testChanges(change(), isTest).rewritten, ['`src/math.test.ts` (1 line)', '`src/other.test.ts` (now `src/other.old.ts`, which is not a test file)']);
  repo.branch('change');
  repo.remove('src/other.test.ts');
  assert.deepEqual(testChanges(change(), isTest).rewritten, ['`src/other.test.ts` (deleted)']);
});

test('commenting a test out loses its lines, and a comment or a string that says the same does not count', () => {
  repo.write('src/math.test.ts', SUITE.replace("test('subtracts'", "/* later\ntest('subtracts'").replace(/\n$/, '\n*/\n'));
  repo.write('src/other.test.ts', SUITE.replace("'adds'", "'adds /* numbers */'"));
  assert.deepEqual(testChanges(change(), isTest).rewritten, ['`src/math.test.ts` (2 lines)', '`src/other.test.ts` (1 line)']);
});

test('new .only and skips are found with their lines, and not in strings, comments or old code', () => {
  repo.write('src/focus.test.ts', [
    "test.only('a', run);",
    "describe.concurrent.only('b', run);",
    "test.only.each([1])('c', run);",
    "fit('d', run);",
    "test('mentions test.only( in its name', run);",
    '// it.only(',
    'fit(width, height);',
    'expect(x).to.only.have.keys();',
    'collection.find({ only: true });',
  ].join('\n'));
  repo.write('test/skips.js', [
    "it.skip('a', run);",
    "test.skipIf(ci)('b', run);",
    "xdescribe('c', run);",
    "test('d', { skip: true }, run);",
    "test('e', { skip: 'flaky' }, run);",
    "test('f', (t) => t.skip());",
    "test.todo('g');",
    'repository.find({ skip: 10, take: 5 });',
  ].join('\n'));
  repo.write('src/app.ts', "it.only('a', run);\n");
  repo.write('.gitattributes', '*.ts binary\n*.js -diff\n');
  assert.deepEqual(testChanges(change(), isTest), { only: ['`src/focus.test.ts:1-4`'], skipped: ['`test/skips.js:1-7`'], rewritten: [] });
});

test('typeEscapes counts any in type positions and the compiler directives', () => {
  const source = [
    'const a: any = 1;', // 1
    'const b = x as any;', // 2
    'const c: Array<any> = [], d: Record<string, any> = {};', // 3 twice
    'type E = string | any;', // 4
    'function f(...args: any[]): any {}', // 5 twice
    '// @ts-ignore', // 6
    '/* @ts-expect-error because */', // 7
    'z.any(); expect.any(String); promise.any = 1;',
    'const any = 1; const g = { any: 1 }; // any: any',
    "const h = 'x as any'; if (list.some(any)) {}",
    'const i = many as anything;',
    'const j = flag ? any : other;',
    'type K = [string, ...any];', // 13
  ].join('\n');
  assert.deepEqual(typeEscapes(source, 'a.ts'), [1, 2, 3, 3, 4, 5, 5, 6, 7, 13]);
  assert.deepEqual(typeEscapes(source, 'a.js'), [6, 7], 'any is only a type in TypeScript');
});

test('type escapes are reported when the changed files have more of them, wherever they moved', () => {
  repo.write('src/api.ts', 'export const call = (x: unknown): any => x;\n');
  repo.write('src/new.ts', 'export let a: any;\n');
  repo.write('src/new.test.ts', 'let fake: any; let other: any;\n');
  assert.equal(typeEscapeGrowth(change(), excluded), null, 'one left, one arrived');
  repo.write('src/new.ts', '// @ts-nocheck\nexport let a: any;\nexport let b: any;\n');
  assert.deepEqual(typeEscapeGrowth(change(), excluded), { before: 2, after: 4, where: ['`src/new.ts:1-3`'] });
});

test('controlChanges lists what decides how the change is checked, and nothing else', () => {
  repo.write('.github/workflows/ci.yml', 'on: push\n');
  repo.write('.github/CODEOWNERS', '* @me\n');
  repo.write('packages/api/tsconfig.build.json', {});
  for (const file of ['vitest.config.ts', 'vitest.unit.config.ts', 'vite.config.test.ts', 'jest.config.unit.js', '.npmrc']) repo.write(`packages/api/${file}`, '');
  repo.write('src/configs/jest.ts', '');
  repo.write('scripts/quality-gate/cli.mts', '');
  repo.write('scripts/quality-gate/util.mts', '');
  repo.write('scripts/other.mts', '');
  repo.write('src/api.ts', '');
  repo.write('packages/api/package.json', { scripts: { test: 'true' } });
  repo.write('package.json', { scripts: { test: 'vitest run --passWithNoTests', 'test:unit': 'x', build: 'vite build' }, jest: {}, dependencies: { a: '1' } });
  repo.remove('eslint.config.js');
  assert.deepEqual(controlChanges(change(), 'scripts/quality-gate'), [
    '`.github/CODEOWNERS`',
    '`.github/workflows/ci.yml`',
    '`eslint.config.js` (deleted)',
    '`package.json`: `scripts.test`, `scripts.lint`, `scripts.test:unit`, `jest`',
    '`packages/api/.npmrc`',
    '`packages/api/jest.config.unit.js`',
    '`packages/api/tsconfig.build.json`',
    '`packages/api/vite.config.test.ts`',
    '`packages/api/vitest.config.ts`',
    '`packages/api/vitest.unit.config.ts`',
    '`scripts/quality-gate/` (the gate itself)',
  ]);
});

test('the default test files are the names test runners look for', () => {
  for (const file of ['a.test.ts', 'src/a.spec.js', 'src/a-test.js', 'src/a_test.mjs', 'test-a.js', 'src/test.js', 'e2e/a.cy.js', 'src/__tests__/a.js', 'test/a.js']) assert.ok(isTest(file), file);
  for (const file of ['src/a.ts', 'src/testing.ts', 'src/latest.ts', 'src/contest.js', 'src/attest-a.ts']) assert.ok(!isTest(file), file);
});
