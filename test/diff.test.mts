import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { localPath, parseAddedLines, parseNameStatus, readChange, textAfter, textBefore } from '../template/scripts/quality-gate/diff.mts';
import { createRepo } from './repo.mts';

const repo = createRepo();
after(() => repo.dispose());

test('parseAddedLines reads added ranges, and a changed line cannot pass for a header', () => {
  const diff = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -0,0 +1,3 @@',
    '+x',
    '+++ /dev/null',
    '+@@ -1 +900,5 @@',
    '@@ -10 +13 @@',
    '--- a/other.ts',
    '\\ No newline at end of file',
    '+new',
    '\\ No newline at end of file',
    '@@ -20,2 +23,0 @@',
    '-gone',
    '-gone',
    'diff --git "a/src/b\\"c\\\\d\\t\\001.ts" "b/src/b\\"c\\\\d\\t\\001.ts"',
    '+++ "b/src/b\\"c\\\\d\\t\\001.ts"',
    '@@ -0,0 +7 @@',
    '+x',
    'diff --git a/old.ts b/old.ts',
    '--- a/old.ts',
    '+++ /dev/null',
    '@@ -1,2 +0,0 @@',
    '-a',
    '-b',
    '',
  ].join('\n');
  assert.deepEqual([...parseAddedLines(diff)], [['src/a.ts', [1, 2, 3, 13]], ['src/b"c\\d\t\x01.ts', [7]]]);
});

test('parseNameStatus tells new, changed, renamed and deleted files apart', () => {
  assert.deepEqual(parseNameStatus(['M', 'a', 'A', 'b', 'D', 'c', 'R087', 'd', 'e', 'C100', 'a', 'f']), [
    { path: 'a', from: 'a', deleted: false },
    { path: 'b', from: null, deleted: false },
    { path: 'c', from: 'c', deleted: true },
    { path: 'e', from: 'd', deleted: false },
    { path: 'f', from: null, deleted: false },
  ]);
});

test('readChange compares the working tree with the merge base, from the root and from a package', () => {
  const long = Array.from({ length: 20 }, (_, index) => `export const v${index} = ${index};`).join('\n');
  repo.write('.gitignore', 'dist/\n');
  repo.write('packages/api/src/old name.ts', `${long}\n`);
  repo.write('packages/api/src/gone.ts', 'export {};\n');
  repo.write('packages/web/ação.ts', 'const a = 1;\n');
  repo.commit('base');
  repo.git('switch', '--quiet', '--create', 'change');
  repo.git('mv', 'packages/api/src/old name.ts', 'packages/api/src/new.ts');
  repo.write('packages/api/src/new.ts', `${long}\nexport const extra = 1;\n`);
  repo.remove('packages/api/src/gone.ts');
  repo.commit('change');
  repo.write('packages/web/ação.ts', 'const a = 1;\nconst b = 2;\n');
  repo.write('packages/api/untracked.ts', 'a\nb');
  repo.write('packages/api/untracked.bin', 'a\nb');
  repo.write('dist/ignored.ts', 'x\n');

  const change = readChange('main', join(repo.dir, 'packages/api'));
  assert.ok(change);
  assert.equal(change.root, repo.dir);
  assert.equal(change.prefix, 'packages/api/');
  assert.deepEqual(change.files.toSorted((a, b) => (a.path < b.path ? -1 : 1)), [
    { path: 'packages/api/src/gone.ts', from: 'packages/api/src/gone.ts', deleted: true },
    { path: 'packages/api/src/new.ts', from: 'packages/api/src/old name.ts', deleted: false },
    { path: 'packages/api/untracked.bin', from: null, deleted: false },
    { path: 'packages/api/untracked.ts', from: null, deleted: false },
    { path: 'packages/web/ação.ts', from: 'packages/web/ação.ts', deleted: false },
  ]);
  assert.deepEqual([...change.added], [['src/new.ts', [21]], ['untracked.ts', [1, 2]]]);
  assert.deepEqual([...change.before], [['packages/api/src/gone.ts', 'export {};\n'], ['packages/api/src/old name.ts', `${long}\n`], ['packages/web/ação.ts', 'const a = 1;\n']]);
  assert.equal(localPath(change, 'packages/web/ação.ts'), null);
  assert.equal(textBefore(change, 'packages/web/ação.ts'), 'const a = 1;\n');
  assert.equal(textAfter(change, 'packages/web/ação.ts'), 'const a = 1;\nconst b = 2;\n');
  assert.equal(textBefore(change, null), null);
  assert.equal(textAfter(change, 'packages/api/src/gone.ts'), null);
  assert.deepEqual([...(readChange('main', repo.dir)?.added.keys() ?? [])], ['packages/api/src/new.ts', 'packages/web/ação.ts', 'packages/api/untracked.ts']);
  assert.equal(readChange('no-such-branch', repo.dir), null);
});
