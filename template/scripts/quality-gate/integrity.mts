/**
 * Whether the change weakens what checks it: focused, skipped or rewritten tests, ways around
 * the type checker, and edits to the files that decide how the change is verified. Each one
 * compares the changed files with their version at the merge base; nothing is in the baseline.
 */
import { localPath, textAfter, textBefore, type Change, type ChangedFile } from './diff.mts';
import { IMPORT_LINE, PUNCTUATION_ONLY, stripSource } from './duplication.mts';
import { SOURCE } from './lint.mts';
import { code, isRecord, lineRanges, parseJson, shortList } from './util.mts';

type Matcher = (file: string) => boolean;

// --- Tests -------------------------------------------------------------------

const CALL = '\\b(?:describe|context|suite|it|test|specify|bench)(?:\\.\\w+)*';
const ONLY = new RegExp(`${CALL}\\.only\\b|^\\.only\\s*(?:\\(|\\.each)|\\b(?:fit|fdescribe|fcontext)\\s*\\(\\s*L\\b`);
const SKIP = new RegExp(
  `${CALL}\\.(?:skip|skipIf|runIf|todo|fixme|fails|failing)\\b|^\\.(?:skip|todo)\\s*\\(|\\b(?:xit|xtest|xdescribe|xcontext|xspecify)\\s*\\(` +
    '|\\b(?:t|ctx|this|context)\\.(?:skip|todo)\\s*\\(|\\bskip\\s*:\\s*(?:true|L)\\b',
);

export type TestChanges = {
  /** Added `.only` and added skips, as "`file:12, 20`". */
  only: string[];
  skipped: string[];
  /** Existing test files that lost lines, with how many; deleted ones say so. */
  rewritten: string[];
};

export function testChanges(change: Change, isTest: Matcher): TestChanges {
  const result: TestChanges = { only: [], skipped: [], rewritten: [] };
  for (const { path, from, deleted } of change.files) {
    const file = localPath(change, path) ?? path;
    const before = localPath(change, from ?? '');
    if (before !== null && isTestSource(before, isTest)) {
      if (deleted) result.rewritten.push(`${code(before)} (deleted)`);
      else if (!isTestSource(file, isTest)) result.rewritten.push(`${code(before)} (now ${code(file)}, which is not a test file)`);
      else {
        const lost = lostLines(textBefore(change, from) ?? '', textAfter(change, path) ?? '');
        if (lost !== null) result.rewritten.push(`${code(file)} (${lost})`);
      }
    }
    if (deleted || !isTestSource(file, isTest)) continue;
    const added = new Set(change.added.get(file));
    const source = stripSource(textAfter(change, path) ?? '');
    const matching = (pattern: RegExp): number[] => [...added].filter((line) => pattern.test(source[line - 1] ?? ''));
    for (const [pattern, list] of [[ONLY, result.only], [SKIP, result.skipped]] as const) {
      const lines = matching(pattern);
      if (lines.length > 0) list.push(code(`${file}:${lineRanges(lines)}`));
    }
  }
  return result;
}

function isTestSource(file: string, isTest: Matcher): boolean {
  return isTest(file) && (SOURCE.test(file) || file.endsWith('.snap'));
}

/**
 * Lines of an existing test the new version no longer has, wherever they moved; null when none.
 * Added cases, imports, comments and indentation do not count, so growing a test file is quiet.
 */
function lostLines(before: string, after: string): string | null {
  const kept = new Map<string, number>();
  for (const line of demands(after)) kept.set(line, (kept.get(line) ?? 0) + 1);
  let lost = 0;
  for (const line of demands(before)) {
    const left = kept.get(line) ?? 0;
    if (left === 0) lost++;
    else kept.set(line, left - 1);
  }
  return lost === 0 ? null : `${lost} line${lost === 1 ? '' : 's'}`;
}

function demands(source: string): string[] {
  return stripSource(source, 'keep').filter((line) => !IMPORT_LINE.test(line) && !PUNCTUATION_ONLY.test(line));
}

// --- Type escapes ------------------------------------------------------------

/** `any` where a type goes. Not an identifier, a property or a call: `z.any()`, `{ any: 1 }`. */
const ANY = /(?:[:<|&,=[]|=>|\.{3}|\b(?:as|extends|is|satisfies|keyof))\s*(?:readonly\s+)?any\b(?!\s*[.(]|\??:)/g;
const DIRECTIVE = /(?:\/\/+|\/\*+|^\s*\*)\s*@ts-(?:ignore|expect-error|nocheck)\b/;
const TYPESCRIPT = /\.[cm]?tsx?$/;

/** The line of every way around the type checker; a line with two is listed twice. */
export function typeEscapes(source: string, file: string): number[] {
  const stripped = TYPESCRIPT.test(file) ? stripSource(source) : [];
  return source.split('\n').flatMap((raw, index) => {
    const count = (stripped[index]?.match(ANY)?.length ?? 0) + (DIRECTIVE.test(raw) ? 1 : 0);
    return Array.from({ length: count }, () => index + 1);
  });
}

/** Totals over the changed source files, and where the new ones are; null when the total did not grow. */
export function typeEscapeGrowth(change: Change, excluded: Matcher): { before: number; after: number; where: string[] } | null {
  const isSource = (file: string | null): file is string => file !== null && SOURCE.test(file) && !excluded(file);
  let before = 0;
  let after = 0;
  const where: string[] = [];
  for (const { path, from, deleted } of change.files) {
    const old = from === null ? null : localPath(change, from);
    const file = localPath(change, path);
    const was = isSource(old) ? typeEscapes(textBefore(change, from) ?? '', old).length : 0;
    const now = !deleted && isSource(file) ? typeEscapes(textAfter(change, path) ?? '', file) : [];
    before += was;
    after += now.length;
    if (file === null || now.length <= was) continue;
    const added = new Set(change.added.get(file));
    const fresh = now.filter((line) => added.has(line));
    where.push(code(`${file}:${lineRanges(fresh.length > 0 ? fresh : now)}`));
  }
  return after > before ? { before, after, where } : null;
}

// --- How the change is checked -----------------------------------------------

/** Files that decide what the checks do, wherever they are: a nested config can switch rules off. */
const CONTROL_FILES = [
  /^\.github\/(workflows|actions)\//,
  /(^|\/)CODEOWNERS$/,
  /(^|\/)(eslint\.config\.[cm]?[jt]s|\.eslintrc(\.\w+)?|\.eslintignore|eslint-suppressions\.json)$/,
  /(^|\/)tsconfig[^/]*\.json$/,
  /(^|\/)(vitest|vite|jest|playwright|cypress)\.([\w-]+\.)*(config|workspace)\.([\w-]+\.)*([cm]?[jt]s|json)$/,
  /(^|\/)(\.c8rc|\.nycrc|\.mocharc)(\.\w+)?$/,
  /(^|\/)(bunfig\.toml|\.npmrc|\.yarnrc\.yml)$/,
];
const CONTROL_SCRIPT = /^(pre|post)?(lint|test|typecheck|type-check|check)\b/;
const CONTROL_FIELDS = ['jest', 'eslintConfig', 'c8', 'nyc', 'mocha'];

/**
 * The files of the change that alter how it is checked. `gateFolder` is relative to the
 * repository root. A change that adds the gate brings files of this kind; there only the
 * ones that already existed are named, and with them a gate that was in another folder.
 */
export function controlChanges(change: Change, gateFolder: string, adopting = false): string[] {
  const found = new Set<string>();
  const patterns = adopting ? [...CONTROL_FILES, /(^|\/)quality-gate\.(config|baseline)\.json$/] : CONTROL_FILES;
  for (const file of change.files) {
    if (adopting && file.from === null) continue;
    for (const path of [file.path, file.from ?? file.path]) {
      if (path.startsWith(`${gateFolder}/`)) found.add(`${code(`${gateFolder}/`)} (the gate itself)`);
      else if (patterns.some((pattern) => pattern.test(path))) found.add(`${code(path)}${file.deleted ? ' (deleted)' : ''}`);
    }
    if (/(^|\/)package\.json$/.test(file.path)) {
      const keys = controlKeys(change, file);
      if (keys.length > 0) found.add(`${code(file.path)}: ${shortList(keys.map(code))}`);
    }
  }
  return [...found].sort();
}

/** The lint and test scripts, and tool settings, that differ between two versions of a package.json. */
function controlKeys(change: Change, { path, from }: ChangedFile): string[] {
  if (from === null) return []; // a new package has no checks to weaken
  const before = controlSettings(parseJson(textBefore(change, from)));
  const after = controlSettings(parseJson(textAfter(change, path)));
  return [...new Set([...before.keys(), ...after.keys()])].filter((key) => before.get(key) !== after.get(key));
}

function controlSettings(manifest: unknown): Map<string, string> {
  const settings = new Map<string, string>();
  if (!isRecord(manifest)) return settings;
  for (const [name, script] of Object.entries(isRecord(manifest.scripts) ? manifest.scripts : {})) {
    if (CONTROL_SCRIPT.test(name)) settings.set(`scripts.${name}`, String(script));
  }
  for (const field of CONTROL_FIELDS) if (field in manifest) settings.set(field, JSON.stringify(manifest[field]));
  return settings;
}
