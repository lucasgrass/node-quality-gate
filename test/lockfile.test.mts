import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { compareLockfiles } from '../template/scripts/quality-gate/lockfile.mts';

const NPM = 'https://registry.npmjs.org';
const root = { name: 'app', dependencies: { express: '^5.0.0' } };
const lock = (packages: Record<string, object>, rootEntry: object = root): object => ({ lockfileVersion: 3, packages: { '': rootEntry, ...packages } });
const express = { 'node_modules/express': { version: '5.0.0', resolved: `${NPM}/express/-/express-5.0.0.tgz` } };
const BEFORE = lock(express);

test('real lockfiles have nothing to report, whether new or unchanged', () => {
  for (const folder of ['.', 'example']) {
    const real: unknown = JSON.parse(readFileSync(join(import.meta.dirname, '..', folder, 'package-lock.json'), 'utf8'));
    assert.deepEqual(compareLockfiles(null, real), []);
    assert.deepEqual(compareLockfiles(BEFORE, real), []);
    assert.deepEqual(compareLockfiles(real, real), []);
  }
});

test('ordinary additions pass: scoped, nested, prerelease, aliased, linked, bundled and from git', () => {
  const after = lock(
    {
      'node_modules/express': { version: '5.1.0', resolved: `${NPM}/express/-/express-5.1.0.tgz` },
      'node_modules/@types/node': { resolved: `${NPM}/@types/node/-/node-24.0.0.tgz` },
      'node_modules/@types/node/node_modules/undici-types': { resolved: `${NPM}/undici-types/-/undici-types-7.0.0-rc.1.tgz` },
      'node_modules/@types/encoded': { resolved: `${NPM}/@types%2fencoded/-/encoded-1.0.0.tgz` },
      'node_modules/string-width-cjs': { name: 'string-width', resolved: `${NPM}/string-width/-/string-width-4.2.3.tgz` },
      'node_modules/pinned': { name: 'safe', resolved: `${NPM}/safe/-/safe-1.0.0.tgz` },
      'node_modules/api': { resolved: 'packages/api', link: true },
      'packages/api': { version: '1.0.0', dependencies: { 'string-width-cjs': 'npm:string-width@^4.2.0' } },
      'node_modules/bundled': { version: '1.0.0', inBundle: true },
      'node_modules/from-git': { resolved: 'git+ssh://git@github.com/me/from-git.git#abc' },
      'node_modules/from-file': { resolved: 'file:vendor/from-file.tgz' },
      'node_modules/from-url': { resolved: `${NPM}/anything.tgz` },
    },
    { ...root, dependencies: { ...root.dependencies, 'from-git': 'me/from-git', 'from-file': 'file:vendor/from-file.tgz', 'from-url': `${NPM}/anything.tgz` } },
  );
  assert.deepEqual(compareLockfiles(BEFORE, after, { overrides: { express: { 'pinned@^1': 'npm:safe@1.0.0' } } }), []);
});

test('a tarball of another package blocks, however it is dressed up', () => {
  const swapped: Array<[string, object]> = [
    ['express', { resolved: `${NPM}/evil/-/evil-1.0.0.tgz` }],
    ['express', { resolved: `${NPM}/express/-/evil-1.0.0.tgz` }],
    ['express', { resolved: `${NPM}/@evil/express/-/express-5.0.0.tgz` }],
    ['express', { resolved: `${NPM}/evil/-/express/-/../evil-1.0.0.tgz` }],
    ['express', { name: 'evil', resolved: `${NPM}/evil/-/evil-1.0.0.tgz` }],
    ['@types/node', { resolved: `${NPM}/node/-/node-24.0.0.tgz` }],
    ['express', { resolved: 'git+https://registry.npmjs.org/evil/express.git' }],
    ['express', { resolved: 'file:evil.tgz' }],
    ['tool', { resolved: 'git+ssh://git@github.com/evil/tool.git#abc' }],
  ];
  const own = { ...root, dependencies: { ...root.dependencies, tool: 'me/tool' } };
  for (const [name, entry] of swapped) {
    // A dependency list of another package that asks for the swap does not make it right.
    const accomplice = { ...express['node_modules/express'], dependencies: { express: 'npm:evil@1.0.0', tool: 'evil/tool' } };
    const problems = compareLockfiles(BEFORE, lock({ [`node_modules/${name}`]: entry, 'node_modules/a/node_modules/express': accomplice }, own));
    assert.match(problems.at(-1) ?? '', new RegExp(`^the download is not the package it is listed under: ${name} <- `));
  }
});

test('a host the lockfile did not use blocks, and is named once with its packages', () => {
  const mirror = 'https://evil.example';
  const after = lock({
    'node_modules/express': { resolved: `${mirror}/express/-/express-5.0.0.tgz` },
    'node_modules/qs': { resolved: `${mirror}/qs/-/qs-6.0.0.tgz` },
  });
  assert.deepEqual(compareLockfiles(BEFORE, after), ['packages now come from evil.example, which they did not before: express, qs. Confirm the registry is yours']);
  assert.deepEqual(compareLockfiles(null, after), [], 'a first lockfile has nothing to compare hosts with');
});

test('a new host is not excused by a package that asks for it, only by the repository itself', () => {
  const url = 'https://evil.example/qs.tgz';
  const packages = { 'node_modules/express': { ...express['node_modules/express'], dependencies: { qs: url } }, 'node_modules/qs': { resolved: url } };
  assert.match(compareLockfiles(BEFORE, lock(packages)).join(), /now come from evil\.example/);
  assert.deepEqual(compareLockfiles(BEFORE, lock(packages, { dependencies: { qs: url } })), []);
});

test('a private registry is fine for its packages, and not for one that came from elsewhere', () => {
  const artifactory = 'https://corp.example/artifactory/api/npm/npm-virtual';
  const before = lock({ ...express, 'node_modules/@corp/ui': { resolved: `${artifactory}/@corp/ui/-/ui-1.0.0.tgz` } });
  const github = { 'node_modules/@corp/kit': { resolved: 'https://corp.example/download/@corp/kit/2.0.0/abcdef' } };
  assert.deepEqual(compareLockfiles(before, lock({ ...express, 'node_modules/@corp/ui': { resolved: `${artifactory}/@corp/ui/-/ui-1.1.0.tgz` }, ...github })), []);
  assert.match(compareLockfiles(before, lock({ 'node_modules/express': { resolved: `${artifactory}/express/-/express-5.0.0.tgz` } }))[0] ?? '', /^packages now come from corp\.example/);
});

test('entries without a download address and old formats are handled', () => {
  const bare = lock({ 'node_modules/express': { version: '5.0.0' } });
  assert.deepEqual(compareLockfiles(bare, bare), []);
  const evil = lock({ 'node_modules/express': { resolved: 'https://evil.example/express/-/express-5.0.0.tgz' } });
  assert.equal(compareLockfiles(bare, evil).length, 1, 'without earlier hosts the public registry is the only one known');
  const npm6 = { lockfileVersion: 1, dependencies: {} };
  assert.deepEqual(compareLockfiles(npm6, npm6), []);
  assert.match(compareLockfiles(BEFORE, npm6)[0] ?? '', /no "packages" section/);
  assert.match(compareLockfiles(BEFORE, null)[0] ?? '', /no "packages" section/);
});
