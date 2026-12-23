import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { compareLockfiles } from '../template/scripts/quality-gate/lockfile.mts';
import { parseJson } from '../template/scripts/quality-gate/util.mts';

const NPM = 'https://registry.npmjs.org';
const GITHUB = 'git+ssh://git@github.com';
const root = { name: 'app', dependencies: { express: '^5.0.0' } };
/** The package.json files on disk, by folder. */
type Manifests = Record<string, object>;
const lock = (packages: Record<string, object>): object => ({ lockfileVersion: 3, packages: { '': root, ...packages } });
const compare = (before: unknown, after: unknown, manifests: Manifests = { '': root }): string[] => compareLockfiles(before, after, (folder) => manifests[folder] ?? null);
const asking = (dependencies: object, more: object = {}): Manifests => ({ '': { ...root, dependencies: { ...root.dependencies, ...dependencies }, ...more } });

const entry = (name: string, version: string, more: object = {}): object => ({ version, resolved: `${NPM}/${name}/-/${name.replace(/^@.*\//, '')}-${version}.tgz`, ...more });
const express = { 'node_modules/express': { ...entry('express', '5.0.0'), dependencies: { ms: '^2.0.0' } } };
const BEFORE = lock(express);
const MISPLACED = /^the download is not the package it is listed under: /;

test('real lockfiles have nothing to report, whether new or unchanged', () => {
  for (const folder of ['.', 'example']) {
    const read = (file: string): unknown => parseJson(readFileSync(join(import.meta.dirname, '..', folder, file), 'utf8'));
    const real = read('package-lock.json');
    const manifests = { '': read('package.json') as object };
    assert.deepEqual(compare(null, real, manifests), []);
    assert.deepEqual(compare(BEFORE, real, manifests), []);
    assert.deepEqual(compare(real, real, manifests), []);
  }
});

test('ordinary additions pass: scoped, nested, prerelease, build metadata, aliased, workspace, bundled', () => {
  const after = lock({
    'node_modules/express': entry('express', '5.1.0'),
    'node_modules/@types/node': entry('@types/node', '24.0.0'),
    'node_modules/@types/node/node_modules/undici-types': entry('undici-types', '7.0.0-rc.1'),
    'node_modules/@types/encoded': { version: '1.0.0', resolved: `${NPM}/@types%2fencoded/-/encoded-1.0.0.tgz` },
    'node_modules/built': { version: '1.0.0+build.5', resolved: `${NPM}/built/-/built-1.0.0.tgz` },
    'node_modules/@isaacs/cliui': entry('@isaacs/cliui', '8.0.0', { dependencies: { 'string-width-cjs': 'npm:string-width@^4.2.0' } }),
    'node_modules/string-width-cjs': entry('string-width', '4.2.3', { name: 'string-width' }),
    'node_modules/pinned': entry('safe', '1.0.0', { name: 'safe' }),
    'node_modules/api': { resolved: 'packages/api', link: true },
    'packages/api': { version: '1.0.0' },
    'node_modules/unnamed': { resolved: 'packages/unnamed', link: true },
    'packages/unnamed': {},
    'packages/api/node_modules/own-alias': entry('safe', '1.0.0', { name: 'safe' }),
    'node_modules/bundled': { version: '1.0.0', inBundle: true },
  });
  const manifests = {
    ...asking({}, { workspaces: ['./packages/*/'], overrides: { express: { 'pinned@^1': 'npm:safe@1.0.0' } } }),
    'packages/api': { name: 'api', dependencies: { 'own-alias': 'npm:safe@1.0.0' } },
    'packages/unnamed': {},
  };
  assert.deepEqual(compare(BEFORE, after, manifests), []);
});

test('git repositories, URLs and files pass when package.json asks for them, however it is written', () => {
  const places: Array<[string, string]> = [
    ['me/lib', `${GITHUB}/me/lib.git#abc`],
    ['me/lib#semver:^1.0.0', `${GITHUB}/me/lib.git#abc`],
    ['github:me/lib', 'https://codeload.github.com/me/lib/tar.gz/abc'],
    ['git@github.com:me/lib.git', `${GITHUB}/me/lib.git#abc`],
    ['git+ssh://git@github.com:me/lib.git#v1', `${GITHUB}/me/lib.git#abc`],
    ['https://github.com/me/lib', 'git+https://github.com/me/lib.git#abc'],
    ['https://github.com/me/lib/tree/main', `${GITHUB}/me/lib.git#abc`],
    ['https://www.github.com/me/lib', `${GITHUB}/me/lib.git#abc`],
    ['gitlab:group/sub/lib', 'git+ssh://git@gitlab.com/group/sub/lib.git#abc'],
    ['gist:11081aaa281', 'git+ssh://git@gist.github.com/11081aaa281.git#abc'],
    ['gist:me/11081aaa281', 'git+ssh://git@gist.github.com/11081aaa281.git#abc'],
    ['sourcehut:~me/lib', 'git+ssh://git@git.sr.ht/~me/lib.git#abc'],
    ['ssh://git@git.corp.example:2222/team/lib.git', 'git+ssh://git@git.corp.example:2222/team/lib.git#abc'],
    ['https://files.example/anything.tgz', 'https://files.example/anything.tgz'],
    ['file:vendor/lib.tgz', 'file:vendor/lib.tgz'],
    ['./lib.tgz', 'file:lib.tgz'],
    ['lib.tgz', 'file:lib.tgz'],
  ];
  for (const [spec, resolved] of places) {
    assert.deepEqual(compare(BEFORE, lock({ ...express, 'node_modules/lib': { version: '1.0.0', resolved } }), asking({ lib: spec })), [], spec);
    const evil = resolved.replace(/lib|anything|11081/, 'evil');
    assert.match(compare(BEFORE, lock({ ...express, 'node_modules/lib': { version: '1.0.0', resolved: evil } }), asking({ lib: spec })).at(-1) ?? '', MISPLACED, `${spec} <- ${evil}`);
  }
});

test('a file is looked for from the folder of the package.json that asks for it', () => {
  const after = lock({
    ...express,
    'packages/a': {},
    'node_modules/ms': { version: '2.0.0', resolved: 'file:packages/ms.tgz' },
    'packages/a/node_modules/near': { version: '1.0.0', resolved: 'file:packages/a/near.tgz' },
    'node_modules/shared': { resolved: '../shared', link: true },
  });
  const from = (folder: string): Manifests => ({ ...asking({}), [folder]: { dependencies: { ms: 'file:../ms.tgz', near: 'file:near.tgz', shared: 'file:../../../shared' } } });
  assert.deepEqual(compare(BEFORE, after, from('packages/a')), []);
  assert.match(compare(BEFORE, after, from(''))[0] ?? '', /`ms` <- file:packages\/ms\.tgz, `near` <- .*, `shared` <- /);
});

test('another package blocks, however the lockfile dresses it up', () => {
  const evil = entry('evil', '1.0.0');
  const swapped: Array<[string, object]> = [
    ['express', evil],
    ['express', { version: '1.0.0', resolved: `${NPM}/express/-/evil-1.0.0.tgz` }],
    ['express', { version: '5.0.0', resolved: `${NPM}/@evil/express/-/express-5.0.0.tgz` }],
    ['express', { version: '1.0.0', resolved: `${NPM}/evil/-/express/-/../evil-1.0.0.tgz` }],
    ['express', { version: '5.0.1', resolved: `${NPM}/express/-/express-4.0.0.tgz` }],
    ['express', { version: '5.0.0', resolved: `${NPM}/express%zz/-/express-5.0.0.tgz` }],
    ['express', { ...evil, name: 'evil' }],
    ['express', { name: 'evil', version: '1.0.0' }],
    ['express', { name: 'evil', version: '1.0.0', inBundle: true }],
    ['express', { resolved: 'node_modules/evil', link: true }],
    ['express', { resolved: 'packages/evil', link: true }],
    ['express', { resolved: 'packages/missing', link: true }],
    ['@types/node', { version: '24.0.0', resolved: `${NPM}/node/-/node-24.0.0.tgz` }],
    ['express', { version: '5.0.0', resolved: 'git+https://registry.npmjs.org/evil/express.git' }],
    ['express', { version: '5.0.0', resolved: 'https://github.com/evil/express/releases/download/v5/express-5.0.0.tgz' }],
    ['express', { version: '5.0.0', resolved: 'file:evil.tgz' }],
    ['tool', { version: '1.0.0', resolved: `${GITHUB}/evil/tool.git#abc` }],
    ['ms', { ...evil, name: 'evil' }],
  ];
  const requests = { express: 'npm:evil@1.0.0', tool: 'evil/tool', ms: 'npm:evil@1.0.0' };
  for (const [name, value] of swapped) {
    // Neither the lockfile's copy of the root, nor a package that was already there, can ask for the swap; a new
    // package can, for what the repository does not ask for itself.
    const others = { '': { dependencies: requests }, 'node_modules/express': { ...entry('express', '5.0.0'), dependencies: requests } };
    const accomplice = name === 'ms' ? {} : { 'node_modules/new': entry('new', '1.0.0', { dependencies: { ...requests, '@types/node': 'npm:node@24' } }) };
    const after = lock({ ...others, ...accomplice, [`node_modules/${name}`]: value });
    const manifests = { ...asking({ tool: 'me/tool', '@types/node': '^24.0.0' }), 'packages/evil': { name: 'evil' }, 'node_modules/evil': { name: 'express' } };
    const problems = compare(BEFORE, after, manifests);
    assert.match(problems.at(-1) ?? '', new RegExp(`${MISPLACED.source}\`${name}\` <- `), JSON.stringify(value));
  }
});

test('a package that was already here is not believed about its dependencies, whatever happens to its address', () => {
  const swap = { 'node_modules/ms': entry('evil', '1.0.0', { name: 'evil' }) };
  const dependencies = { ms: 'npm:evil@1.0.0' };
  const { resolved } = express['node_modules/express'] as unknown as { resolved: string };
  for (const address of [undefined, `${resolved}?x=1`, resolved.replace('https', 'http')]) {
    const after = lock({ 'node_modules/express': { version: '5.0.0', resolved: address, dependencies }, ...swap });
    assert.match(compare(BEFORE, after).at(-1) ?? '', /`ms` <- .*evil/, String(address));
  }
});

test('an override can refer to what the root asks for', () => {
  const compat = entry('@preact/compat', '17.1.2', { name: '@preact/compat' });
  const after = lock({ ...express, 'node_modules/react': compat, 'node_modules/react-dom': compat });
  const asks = (overrides: object): Manifests => asking({ react: 'npm:@preact/compat@17' }, { overrides });
  assert.deepEqual(compare(BEFORE, after, asks({ 'react-dom': '$react' })), []);
  assert.deepEqual(compare(BEFORE, after, asks({ 'react-dom': { '.': '$react' } })), []);
  assert.match(compare(BEFORE, after, asks({ 'react-dom': '$express' }))[0] ?? '', /`react-dom` <- /);
});

test('a link needs a workspace or a file: request, not only a folder with the right name', () => {
  const after = lock({ ...express, 'node_modules/ms': { resolved: 'tools/helper', link: true }, 'tools/helper': {} });
  const linked = (more: object, dependencies: object = {}): string[] => compare(BEFORE, after, { ...asking(dependencies, more), 'tools/helper': { name: 'ms' } });
  for (const workspaces of [undefined, ['packages/*'], ['tools']]) assert.match(linked({ workspaces })[0] ?? '', /`ms` <- tools\/helper/, String(workspaces));
  for (const workspaces of [['tools/*'], ['tools/helper'], ['tools/**'], { packages: ['tools/*'] }, ['tools/{helper,other}']]) assert.deepEqual(linked({ workspaces }), [], JSON.stringify(workspaces));
  assert.deepEqual(linked({}, { ms: 'file:tools/helper' }), []);
});

test('a host the lockfile did not use blocks, and is named once with its packages', () => {
  const mirror = 'https://evil.example';
  const after = lock({
    'node_modules/express': { version: '5.0.0', resolved: `${mirror}/express/-/express-5.0.0.tgz` },
    'node_modules/qs': { version: '6.0.0', resolved: `${mirror}/qs/-/qs-6.0.0.tgz` },
  });
  assert.deepEqual(compare(BEFORE, after), ['packages now come from evil.example, which they did not before: `express`, `qs`. Confirm the registry is yours']);
  assert.deepEqual(compare(null, after), [], 'a first lockfile has nothing to compare hosts with');
});

test('a new host is not excused by a package that asks for it, only by the repository itself', () => {
  const url = 'https://evil.example/qs.tgz';
  const after = lock({ 'node_modules/express': entry('express', '5.1.0', { dependencies: { qs: url } }), 'node_modules/qs': { version: '6.0.0', resolved: url } });
  assert.match(compare(BEFORE, after).join(), /now come from evil\.example/);
  assert.deepEqual(compare(BEFORE, after, asking({ qs: url })), []);
});

test('a private registry is fine for its packages, and not for one that came from elsewhere', () => {
  const artifactory = 'https://corp.example/artifactory/api/npm/npm-virtual';
  const ui = (version: string): object => ({ 'node_modules/@corp/ui': { version, resolved: `${artifactory}/@corp/ui/-/ui-${version}.tgz` } });
  const github = { 'node_modules/@corp/kit': { version: '2.0.0', resolved: 'https://corp.example/download/@corp/kit/2.0.0/abcdef' } };
  const before = lock({ ...express, ...ui('1.0.0') });
  assert.deepEqual(compare(before, lock({ ...express, ...ui('1.1.0'), ...github })), []);
  assert.match(compare(before, lock({ 'node_modules/express': { version: '5.0.0', resolved: `${artifactory}/express/-/express-5.0.0.tgz` } }))[0] ?? '', /^packages now come from corp\.example/);
});

test('a git host or a download is not a registry, so the public one is still the one expected', () => {
  const git = { 'node_modules/lib': { version: '1.0.0', resolved: `${GITHUB}/me/lib.git#abc` } };
  const asked = asking({ lib: 'me/lib' });
  assert.deepEqual(compare(lock(git), lock({ ...git, ...express }), asked), [], 'the first package from the registry');
  assert.deepEqual(compare(lock(git), lock({ 'node_modules/lib': entry('lib', '1.0.0') })), [], 'a dependency that moved to it');
  const release = { 'node_modules/qs': { version: '6.0.0', resolved: 'https://github.com/evil/qs/releases/download/v6/qs-6.0.0.tgz' } };
  assert.equal(compare(lock(git), lock({ ...git, ...release }), asked).length, 2);
  for (const site of ['https://raw.githubusercontent.com', 'https://files.example']) {
    const mine = { 'node_modules/lib': { version: '1.0.0', resolved: `${site}/me/lib/v1/lib-1.0.0.tgz` } };
    const theirs = { 'node_modules/qs': { version: '6.0.0', resolved: `${site}/evil/qs/main/x.tgz` } };
    assert.match(compare(lock(mine), lock({ ...mine, ...theirs }), asking({ lib: `${site}/me/lib/v1/lib-1.0.0.tgz` }))[0] ?? '', /^packages now come from /, site);
  }
});

test('a checksum that changes for the same download blocks, and a stronger one next to it does not', () => {
  const ms = (integrity: string, version = '2.0.0'): object => lock({ 'node_modules/ms': entry('ms', version, { integrity }) });
  assert.deepEqual(compare(ms('sha512-a'), ms('sha512-b')), [`the checksum changed for the same download: ${NPM}/ms/-/ms-2.0.0.tgz. Restore the lockfile and run "npm install"`]);
  assert.deepEqual(compare(ms('sha1-a'), ms('sha512-b')), []);
  assert.deepEqual(compare(ms('sha1-a'), ms('sha1-a sha512-b')), []);
  assert.deepEqual(compare(ms('sha512-a'), ms('sha512-b', '2.1.0')), []);
});

test('entries without a download address and old formats are handled', () => {
  const bare = lock({ 'node_modules/express': { version: '5.0.0' } });
  assert.deepEqual(compare(bare, lock({ 'node_modules/express': { version: '5.1.0' }, 'node_modules/ms': { version: '2.0.0' } })), []);
  assert.deepEqual(compare(bare, BEFORE), []);
  const evil = lock({ 'node_modules/express': { version: '5.0.0', resolved: 'https://evil.example/express/-/express-5.0.0.tgz' } });
  assert.equal(compare(bare, evil).length, 1, 'without earlier hosts the public registry is the only one known');
  const npm6 = { lockfileVersion: 1, dependencies: {} };
  assert.deepEqual(compare(npm6, npm6), []);
  assert.deepEqual(compare(null, npm6), [], 'a fixture, or a repository on npm 6');
  assert.match(compare(BEFORE, npm6)[0] ?? '', /no longer has a "packages" section/);
  assert.match(compare(BEFORE, null)[0] ?? '', /no longer has a "packages" section/);
});
