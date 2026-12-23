/**
 * package-lock.json, read offline. `npm ci` installs what the lockfile says without asking
 * whether a tarball belongs to the package it is listed under, and nobody reads that diff.
 * Only entries the change adds or edits are looked at. What was asked for is read from the
 * package.json files on disk, never from the lockfile, which is the file under suspicion.
 */
import { posix, resolve } from 'node:path';
import { textAfter, textBefore, type Change } from './diff.mts';
import { excluder } from './lint.mts';
import { code, isRecord, parseJson, shortList } from './util.mts';

const LOCKFILE = /(^|\/)(package-lock|npm-shrinkwrap)\.json$/;
const FOLDER = 'node_modules/';
const DEFAULT_HOST = 'registry.npmjs.org';
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

type Packages = Record<string, unknown>;
/** `name` is the folder it is installed in; `pkg` is the package npm says it is (they differ for an alias). */
type Entry = { name: string; pkg: string; version: string; resolved: string; integrity: string; link: boolean; nested: boolean; value: Packages };
/** A version asked for under a name, and the folder of the package.json that asks. */
type Request = { spec: string; folder: string };
/** `own` are the ones of the repository; `others` are made by packages in the lockfile. */
type Requests = { own: Map<string, Request[]>; others: Map<string, Request[]> };
/** The package.json in a folder, from the folder of the lockfile. */
type ManifestIn = (folder: string) => unknown;

/** What is wrong with every npm lockfile the change touches, prefixed with its path. */
export function lockfileProblems(change: Change, excluded: (path: string) => boolean): string[] {
  return change.files
    .filter(({ path, deleted }) => LOCKFILE.test(path) && !deleted && !excluded(path))
    .flatMap(({ path }) => {
      const folder = path.replace(/[^/]*$/, '');
      const before = textBefore(change, `${folder}npm-shrinkwrap.json`) ?? textBefore(change, `${folder}package-lock.json`);
      const manifestIn: ManifestIn = (at) => parseJson(textAfter(change, posix.join(folder, at, 'package.json')));
      return compareLockfiles(parseJson(before), parseJson(textAfter(change, path)), manifestIn).map((problem) => `${code(path)}: ${problem}`);
    });
}

export function compareLockfiles(before: unknown, after: unknown, manifestIn: ManifestIn): string[] {
  const old = packagesOf(before);
  const packages = packagesOf(after);
  // One written by npm 6 is not covered, as the manual says; going back to that format is.
  if (!packages) return old ? ['it no longer has a "packages" section, so its entries cannot be checked. Regenerate it with npm 7 or newer'] : [];
  const previous = entries(old ?? {});
  const known = new Set(previous.map(fingerprint));
  const added = entries(packages).filter((entry) => !known.has(fingerprint(entry)));
  const requests = readRequests(packages, previous, manifestIn);
  return [...(old ? newHosts(added, previous, requests) : []), ...changedChecksums(added, previous), ...misplaced(added, requests, manifestIn)];
}

function packagesOf(lockfile: unknown): Packages | null {
  return isRecord(lockfile) && isRecord(lockfile.packages) ? lockfile.packages : null;
}

/** Everything installed in a node_modules folder. npm leaves `resolved` out when told to; here that is ''. */
function entries(packages: Packages): Entry[] {
  return Object.entries(packages).flatMap(([location, value]) => {
    const at = location.lastIndexOf(FOLDER);
    if (at === -1 || !isRecord(value)) return [];
    const name = location.slice(at + FOLDER.length);
    const text = (key: string, missing = ''): string => (typeof value[key] === 'string' ? value[key] : missing);
    const nested = location.indexOf(FOLDER) !== at;
    return [{ name, pkg: text('name', name), version: text('version'), resolved: text('resolved'), integrity: text('integrity'), link: value.link === true, nested, value }];
  });
}

function fingerprint({ name, link, integrity, pkg, version, resolved }: Entry): string {
  return `${name} ${link} ${integrity} ${pkg}@${version} ${resolved}`;
}

/** What decides the contents of a package: on a registry the version does, whatever address it is read from. */
function identity(entry: Entry): string {
  const published = entry.resolved === '' || isOwnTarball(entry);
  return `${entry.pkg}@${entry.version} ${published ? '' : entry.resolved}`;
}

/** Entries from a registry the package did not come from before; for a new package, one the lockfile did not use. */
function newHosts(added: Entry[], previous: Entry[], { own }: Requests): string[] {
  const all = new Set<string>();
  const byName = new Map<string, Set<string>>();
  const asked = ({ name, resolved }: Entry): boolean => own.get(name)?.some((request) => isPlace(request, resolved)) ?? false;
  for (const { name, resolved } of previous.filter((entry) => isOwnTarball(entry) && !asked(entry))) {
    all.add(hostOf(resolved));
    byName.set(name, (byName.get(name) ?? new Set()).add(hostOf(resolved)));
  }
  if (all.size === 0) all.add(DEFAULT_HOST);
  const moved = new Map<string, Set<string>>();
  for (const entry of added) {
    const { name } = entry;
    const host = hostOf(entry.resolved);
    if (host === '' || (byName.get(name) ?? all).has(host) || asked(entry)) continue;
    moved.set(host, (moved.get(host) ?? new Set()).add(name));
  }
  return [...moved].map(([host, names]) => `packages now come from ${host}, which they did not before: ${shortList([...names].map(code))}. Confirm the registry is yours`);
}

/** A version on a registry never changes, so neither does its checksum. A stronger one may be added next to it. */
function changedChecksums(added: Entry[], previous: Entry[]): string[] {
  const hashes = (integrity: string): Map<string, string> => new Map(integrity.split(/\s+/).map((hash) => [hash.replace(/-.*$/, ''), hash]));
  const before = new Map(previous.filter(isOwnTarball).map(({ resolved, integrity }) => [resolved, hashes(integrity)]));
  const changed = added.filter(({ resolved, integrity }) => [...hashes(integrity)].some(([kind, hash]) => (before.get(resolved)?.get(kind) ?? hash) !== hash));
  if (changed.length === 0) return [];
  return [`the checksum changed for the same download: ${shortList([...new Set(changed.map(({ resolved }) => resolved))])}. Restore the lockfile and run "npm install"`];
}

/** Entries that are not the package they are installed as. */
function misplaced(added: Entry[], { own, others }: Requests, manifestIn: ManifestIn): string[] {
  const wrong = new Set<string>();
  for (const entry of added) {
    const { name, pkg, version, resolved, link, nested } = entry;
    // The repository's own request decides what is at the top; other packages get theirs nested when it differs.
    const direct = own.get(name) ?? [];
    const requests = direct.length > 0 && !nested ? direct : [...direct, ...(others.get(name) ?? [])];
    const named = name === pkg || requests.some(({ spec }) => spec === `npm:${pkg}` || spec.startsWith(`npm:${pkg}@`));
    const right = link ? isWorkspace(name, resolved, manifestIn) : named && (resolved === '' || isOwnTarball(entry));
    if (!right && !requests.some((request) => isPlace(request, resolved))) wrong.add(`${code(name)} <- ${resolved || `${pkg}@${version}`}`);
  }
  if (wrong.size === 0) return [];
  return [`the download is not the package it is listed under: ${shortList([...wrong])}. Delete these entries and run "npm install" to restore them`];
}

/** A link to a folder that the root's `workspaces` covers and whose package.json has that name. */
function isWorkspace(name: string, folder: string, manifestIn: ManifestIn): boolean {
  const [root, manifest] = [manifestIn(''), manifestIn(folder)];
  if (`${folder}/`.includes(FOLDER) || !isRecord(manifest) || !isRecord(root)) return false;
  const { workspaces } = root;
  const listed: unknown = isRecord(workspaces) ? workspaces.packages : workspaces;
  const patterns = (Array.isArray(listed) ? listed : []).map((pattern) => posix.normalize(String(pattern)).replace(/\/$/, ''));
  // Globs the gate does not read, such as {a,b}, get the benefit of the doubt.
  const covered = patterns.some((pattern) => /[{}[\]()!]/.test(pattern)) || excluder(patterns)(posix.normalize(folder));
  return covered && name === (manifest.name ?? posix.basename(folder));
}

function hostOf(resolved: string): string {
  return URL.canParse(resolved) ? new URL(resolved).host : '';
}

/**
 * Whether an entry was downloaded from a registry as the package and version it says it is.
 * Registries put the package before `/-/` (`/@scope/name/-/name-1.0.0.tgz`); the ones that do
 * not still have it somewhere in the path. A site for source code has everybody's `/name/` there.
 */
function isOwnTarball({ pkg, version, resolved }: Entry): boolean {
  if (!/^https?:/.test(resolved) || !URL.canParse(resolved)) return false;
  const { host, pathname } = new URL(resolved);
  let path = pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    return false;
  }
  const at = path.lastIndexOf('/-/');
  const segments = (at === -1 ? path : path.slice(0, at)).split('/');
  const names = segments.map((segment, index) => (segments[index - 1]?.startsWith('@') ? `${segments[index - 1]}/${segment}` : segment));
  if (at === -1) return !CODE_HOSTS.has(host) && names.includes(pkg);
  const file = `${posix.basename(pkg)}-${version.replace(/\+.*$/, '')}`;
  return names.at(-1) === pkg && posix.basename(path).replace(/(\+[^/]*)?\.tgz$/, '') === file;
}

// --- Places a package.json can ask for ------------------------------------------

const SHORTHANDS: Record<string, string> = { github: 'github.com', gitlab: 'gitlab.com', bitbucket: 'bitbucket.org', gist: 'gist.github.com', sourcehut: 'git.sr.ht' };
const CODE_HOSTS = new Set([...Object.values(SHORTHANDS), 'www.github.com', 'codeload.github.com', 'raw.githubusercontent.com']);
const FILE = /^(file:|\.{0,2}\/|~\/)|^[^:]+\.(tgz|tar|tar\.gz)$/i;

/** Whether the request is for this very place: a git repository, a URL or a file, and not a version. */
function isPlace({ spec, folder }: Request, resolved: string): boolean {
  const path = (address: string): string => address.replace(/^file:(\/\/(?=\/))?/, '');
  if (FILE.test(spec)) return resolve(folder, path(spec)) === resolve(path(resolved));
  return !spec.startsWith('npm:') && addressOf(spec) !== '' && addressOf(spec) === addressOf(resolved);
}

/** `host/owner/repository` for each way npm has to write one, `host/path` for a download, '' for a version. */
function addressOf(spec: string): string {
  const bare = spec.replace(/#.*$/, '').replace(/^git\+/, '').replace(/\/$/, '').replace(/\.git$/, '');
  const [, forge, rest = ''] = /^(?:(\w+):)?([^:/@][^:@]*)$/.exec(bare) ?? [];
  const site = SHORTHANDS[forge ?? (rest.includes('/') ? 'github' : '')];
  // git@host:owner/repository
  const url = site ? `https://${site}/${rest}` : bare.replace(/^(?:ssh:\/\/)?(?:[\w.-]+@)?([\w.-]+):(?!\/\/|\d)/, 'ssh://$1/');
  if (!URL.canParse(url)) return '';
  const { host, pathname } = new URL(url);
  if (!CODE_HOSTS.has(host)) return host + pathname;
  const parts = pathname.split('/').filter((part) => part !== '');
  const end = parts.findIndex((part, index) => index > 1 && /^(-|tree|commit|archive|tarball|tar\.gz|releases|get)$/.test(part));
  const repository = parts.slice(host === SHORTHANDS.gist ? -1 : 0, end === -1 ? undefined : end);
  return [host.replace(/^(www|codeload)\./, ''), ...repository].join('/');
}

/**
 * The dependencies of a version never change, so those of one that was already here are read
 * from the lockfile of the base branch. A new package has to be believed.
 */
function readRequests(packages: Packages, previous: Entry[], manifestIn: ManifestIn): Requests {
  const requests: Requests = { own: new Map(), others: new Map() };
  const add = (to: Map<string, Request[]>, name: string, spec: unknown, folder = ''): void => {
    if (typeof spec === 'string') to.set(name, [...(to.get(name) ?? []), { spec, folder }]);
  };
  const addAll = (to: Map<string, Request[]>, manifest: unknown, folder = ''): void => {
    for (const field of isRecord(manifest) ? DEPENDENCY_FIELDS.map((key) => manifest[key]) : []) {
      for (const [name, spec] of Object.entries(isRecord(field) ? field : {})) add(to, name, spec, folder);
    }
  };
  const before = new Map(previous.map((entry) => [identity(entry), entry.value]));
  for (const entry of entries(packages)) addAll(requests.others, before.get(identity(entry)) ?? entry.value);
  for (const folder of new Set(['', ...Object.keys(packages)])) if (!folder.includes(FOLDER)) addAll(requests.own, manifestIn(folder), folder);
  const visit = (overrides: unknown): void => {
    for (const [key, value] of Object.entries(isRecord(overrides) ? overrides : {})) {
      const spec = isRecord(value) ? value['.'] : value;
      // "$name" is whatever the root asks for under that name.
      const root = typeof spec === 'string' && spec.startsWith('$') ? (requests.own.get(spec.slice(1)) ?? []).filter(({ folder }) => folder === '') : [{ spec }];
      for (const request of [...root]) add(requests.own, key.replace(/(?<=.)@.*$/, ''), request.spec);
      visit(value);
    }
  };
  const root = manifestIn('');
  if (isRecord(root)) visit(root.overrides);
  return requests;
}
