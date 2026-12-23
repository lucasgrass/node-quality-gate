import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareDependencies } from '../template/scripts/quality-gate/changes.mts';

const SECTIONS = ['dependencies', 'optionalDependencies', 'peerDependencies'];

test('compareDependencies lists new names per section, sorted, and ignores version bumps', () => {
  const before = { dependencies: { express: '^4.0.0' }, devDependencies: { vitest: '^3.0.0', zod: '^3.0.0' } };
  const after = {
    dependencies: { zod: '^3.0.0', express: '^5.0.0', 'left-pad': '^1.3.0' },
    devDependencies: { vitest: '^3.0.0', eslint: '^10.0.0' },
    peerDependencies: { react: '>=18' },
  };
  assert.deepEqual(compareDependencies(before, after, SECTIONS), [
    { name: 'left-pad', version: '^1.3.0', section: 'dependencies', was: null },
    { name: 'zod', version: '^3.0.0', section: 'dependencies', was: null }, // moved out of devDependencies
    { name: 'react', version: '>=18', section: 'peerDependencies', was: null },
  ]);
  assert.deepEqual(compareDependencies(before, after, ['devDependencies']), [
    { name: 'eslint', version: '^10.0.0', section: 'devDependencies', was: null },
  ]);
});

test('compareDependencies copes with removals and with manifests that are not what they should be', () => {
  assert.deepEqual(compareDependencies({ dependencies: { a: '1' } }, { dependencies: {} }, SECTIONS), []);
  assert.deepEqual(compareDependencies(null, { dependencies: ['a'] }, SECTIONS), []);
  assert.deepEqual(compareDependencies('x', { dependencies: { a: '1' } }, SECTIONS), [
    { name: 'a', version: '1', section: 'dependencies', was: null },
  ]);
});

test('compareDependencies names a known dependency that now points at another place', () => {
  const moved = (was: string, version: string): boolean => compareDependencies({ dependencies: { a: was } }, { dependencies: { a: version } }, SECTIONS).length > 0;
  for (const version of ['npm:evil@^1.0.0', 'evil/a', 'github:evil/a', 'git+ssh://git@github.com/evil/a.git', 'https://evil.example/a.tgz', 'file:../a', './a']) {
    assert.deepEqual(compareDependencies({ dependencies: { a: '^1.0.0' } }, { dependencies: { a: version } }, SECTIONS), [{ name: 'a', version, section: 'dependencies', was: '^1.0.0' }]);
  }
  assert.ok(moved('npm:@me/a@1', 'npm:@evil/a@1'));
  assert.ok(moved('me/a#v1', 'evil/a#v1'));
  assert.ok(!moved('npm:@me/a@1', 'npm:@me/a@2'), 'another version of the same alias');
  assert.ok(!moved('me/a#v1', 'me/a#v2'));
  for (const version of ['^2.0.0', 'latest', 'workspace:*', 'workspace:../a', 'catalog:', 'catalog:react']) assert.ok(!moved('^1.0.0', version), version);
});
