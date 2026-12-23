/**
 * package-lock.json, read offline. `npm ci` installs what the lockfile says without asking
 * whether a tarball belongs to the package it is listed under, and nobody reads that diff.
 * Only entries the change adds or edits are looked at.
 */
import { textAfter, textBefore, type Change } from './diff.mts';
import { isRecord, parseJson, shortList } from './util.mts';

const LOCKFILE = /(^|\/)(package-lock|npm-shrinkwrap)\.json$/;
const FOLDER = 'node_modules/';
const DEFAULT_HOST = 'registry.npmjs.org';
const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

type Packages = Record<string, unknown>;
/** `name` is the folder it is installed in; `pkg` is the package npm says it is (they differ for an alias). */
type Entry = { name: string; pkg: string; resolved: string; nested: boolean };
/**
 * What was asked for under a name: by the repository's own package.json files and `overrides`,
 * and by the packages in the lockfile. Only the first can be trusted, the second is what a
 * tampered lockfile would edit.
 */
type Requests = { own: Map<string, string[]>; others: Map<string, string[]> };

/** What is wrong with every npm lockfile the change touches, prefixed with its path. */
export function lockfileProblems(change: Change): string[] {
  return change.files
    .filter(({ path, deleted }) => LOCKFILE.test(path) && !deleted)
    .flatMap(({ path }) => {
      const folder = path.replace(/[^/]*$/, '');
      const before = textBefore(change, `${folder}npm-shrinkwrap.json`) ?? textBefore(change, `${folder}package-lock.json`);
      const manifest = parseJson(textAfter(change, `${folder}package.json`));
      const problems = compareLockfiles(parseJson(before), parseJson(textAfter(change, path)), manifest);
      return problems.map((problem) => `${path}: ${problem}`);
    });
}

export function compareLockfiles(before: unknown, after: unknown, manifest: unknown = null): string[] {
  const old = packagesOf(before);
  const packages = packagesOf(after);
  if (!packages) {
    // Written by npm 6 or older on both sides: not covered, as the manual says.
    if (isRecord(before) && !old) return [];
    return ['it has no "packages" section, so its entries cannot be checked. Regenerate it with npm 7 or newer'];
  }
  const previous = entries(old ?? {});
  const known = new Set(previous.map(({ name, pkg, resolved }) => `${name} ${pkg} ${resolved}`));
  const added = entries(packages).filter(({ name, pkg, resolved }) => !known.has(`${name} ${pkg} ${resolved}`));
  const requests = readRequests(packages, manifest);
  return [...(old ? newHosts(added, previous, requests) : []), ...misplaced(added, requests)];
}

function packagesOf(lockfile: unknown): Packages | null {
  return isRecord(lockfile) && isRecord(lockfile.packages) ? lockfile.packages : null;
}

/**
 * Entries that name where they were downloaded from. Workspaces, links and bundled packages
 * have no download of their own, and npm leaves `resolved` out when told to.
 */
function entries(packages: Packages): Entry[] {
  return Object.entries(packages).flatMap(([location, value]) => {
    const at = location.lastIndexOf(FOLDER);
    if (at === -1 || !isRecord(value) || typeof value.resolved !== 'string' || value.link === true) return [];
    const name = location.slice(at + FOLDER.length);
    return [{ name, pkg: typeof value.name === 'string' ? value.name : name, resolved: value.resolved, nested: location.indexOf(FOLDER) !== at }];
  });
}

/** Entries from a host the package did not come from before; for a new package, one the lockfile did not use. */
function newHosts(added: Entry[], previous: Entry[], { own }: Requests): string[] {
  const all = new Set<string>();
  const byName = new Map<string, Set<string>>();
  for (const { name, resolved } of previous) {
    all.add(hostOf(resolved));
    byName.set(name, (byName.get(name) ?? new Set()).add(hostOf(resolved)));
  }
  if (all.size === 0) all.add(DEFAULT_HOST);
  const moved = new Map<string, Set<string>>();
  for (const { name, resolved } of added) {
    const host = hostOf(resolved);
    if (host === '' || (byName.get(name) ?? all).has(host) || own.get(name)?.some((spec) => isLocation(spec, resolved))) continue;
    moved.set(host, (moved.get(host) ?? new Set()).add(name));
  }
  return [...moved].map(([host, names]) => `packages now come from ${host}, which they did not before: ${shortList([...names])}. Confirm the registry is yours`);
}

/** Entries whose download does not belong to the package they are installed as. */
function misplaced(added: Entry[], { own, others }: Requests): string[] {
  const wrong = new Set<string>();
  for (const { name, pkg, resolved, nested } of added) {
    // The repository's own request decides what is at the top; other packages get theirs nested when it differs.
    const direct = own.get(name) ?? [];
    const specs = direct.length > 0 && !nested ? direct : [...direct, ...(others.get(name) ?? [])];
    const alias = name === pkg || specs.some((spec) => spec === `npm:${pkg}` || spec.startsWith(`npm:${pkg}@`));
    if (!(alias && belongsTo(resolved, pkg)) && !specs.some((spec) => isLocation(spec, resolved))) wrong.add(`${name} <- ${resolved}`);
  }
  if (wrong.size === 0) return [];
  return [`the download is not the package it is listed under: ${shortList([...wrong])}. Delete these entries and run "npm install" to restore them`];
}

function hostOf(resolved: string): string {
  return URL.canParse(resolved) ? new URL(resolved).host : '';
}

/**
 * Whether a tarball URL is one of `pkg`. Registries put the package before `/-/`
 * (`/@scope/name/-/name-1.0.0.tgz`); the ones that do not still have it somewhere in the path.
 */
function belongsTo(resolved: string, pkg: string): boolean {
  if (!/^https?:/.test(resolved) || !URL.canParse(resolved)) return false;
  let path = new URL(resolved).pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    return false;
  }
  const at = path.lastIndexOf('/-/');
  const segments = (at === -1 ? path : path.slice(0, at)).split('/');
  const names = segments.map((segment, index) => (segments[index - 1]?.startsWith('@') ? `${segments[index - 1]}/${segment}` : segment));
  if (at === -1) return names.includes(pkg);
  return names.at(-1) === pkg && (path.split('/').at(-1) ?? '').startsWith(`${pkg.replace(/^@[^/]*\//, '')}-`);
}

/** Whether `spec` asks for this very download: a git repository, a URL or a file, and not a version. */
function isLocation(spec: string, resolved: string): boolean {
  if (spec.startsWith('npm:') || !/[/:]/.test(spec)) return false;
  const tail = (address: string): string => address.replace(/#.*$/, '').replace(/\.git$/, '').split(/[/:]/).filter((part) => part !== '' && part !== '.').slice(-2).join('/');
  const hosts = hostOf(spec) ? [hostOf(spec)] : ['', 'github.com', 'gitlab.com', 'bitbucket.org'];
  return tail(spec) === tail(resolved) && hosts.includes(hostOf(resolved));
}

function readRequests(packages: Packages, manifest: unknown): Requests {
  const requests: Requests = { own: new Map(), others: new Map() };
  const add = (specs: Map<string, string[]>, name: string, spec: unknown): void => {
    if (typeof spec === 'string') specs.set(name, [...(specs.get(name) ?? []), spec]);
  };
  for (const [location, value] of Object.entries(packages)) {
    if (!isRecord(value)) continue;
    const specs = location.includes(FOLDER) ? requests.others : requests.own;
    for (const field of DEPENDENCY_FIELDS) for (const [name, spec] of Object.entries(isRecord(value[field]) ? value[field] : {})) add(specs, name, spec);
  }
  const visit = (overrides: unknown): void => {
    for (const [key, value] of Object.entries(isRecord(overrides) ? overrides : {})) {
      add(requests.own, key.replace(/(?<=.)@.*$/, ''), isRecord(value) ? value['.'] : value);
      visit(value);
    }
  };
  if (isRecord(manifest)) visit(manifest.overrides);
  return requests;
}
