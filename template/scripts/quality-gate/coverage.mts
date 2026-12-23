/** Coverage from lcov: the project total, and which of the changed lines no test runs. */
import type { PatchCoverage } from './types.mts';
import { lineRanges, round2, toRepoPath } from './util.mts';

export type FileCoverage = {
  /** Lines the runner instrumented, and how many of them ran. */
  found: number;
  hit: number;
  /** Execution count per instrumented line (`DA:` records). */
  lineHits: Map<number, number>;
};

/** Parses an lcov file into one record per source file, keyed by repository-relative path. */
export function parseLcov(text: string, cwd: string): Map<string, FileCoverage> {
  const files = new Map<string, FileCoverage>();
  let path = '';
  let current: FileCoverage | null = null;
  let hasLineSummary = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const separator = line.indexOf(':');
    const key = separator === -1 ? line : line.slice(0, separator);
    const value = separator === -1 ? '' : line.slice(separator + 1);
    if (key === 'SF') {
      path = toRepoPath(value, cwd);
      current = { found: 0, hit: 0, lineHits: new Map() };
      hasLineSummary = false;
    } else if (!current) {
      continue;
    } else if (key === 'DA') {
      recordLine(current, value);
    } else if (key === 'LF') {
      current.found = Number(value);
      hasLineSummary = true;
    } else if (key === 'LH') {
      current.hit = Number(value);
    } else if (key === 'end_of_record') {
      if (!hasLineSummary) summarizeLines(current);
      files.set(path, current);
      current = null;
    }
  }
  return files;
}

/** `DA:<line>,<hits>[,<checksum>]` */
function recordLine(coverage: FileCoverage, value: string): void {
  const [line, hits] = value.split(',');
  const lineNumber = Number(line);
  const hitCount = Number(hits);
  if (Number.isInteger(lineNumber) && Number.isFinite(hitCount)) {
    coverage.lineHits.set(lineNumber, hitCount);
  }
}

/** Some reporters omit LF/LH; derive them from the DA records. */
function summarizeLines(coverage: FileCoverage): void {
  coverage.found = coverage.lineHits.size;
  coverage.hit = [...coverage.lineHits.values()].filter((count) => count > 0).length;
}

/** Project total: percentage of lines, and how many no test runs. Nothing to cover counts as 100%. */
export function coverageTotals(files: Iterable<FileCoverage>): { lines: number; uncovered: number; total: number } {
  let total = 0;
  let hit = 0;
  for (const file of files) {
    total += file.found;
    hit += file.hit;
  }
  return { lines: total === 0 ? 100 : round2((hit / total) * 100), uncovered: total - hit, total };
}

/**
 * Changed source files the coverage report does not mention although it covers a file in the
 * same directory tree. Most runners only report the files the tests loaded, so a new module
 * without tests would otherwise be invisible to both the totals and patch coverage.
 */
export function findUnmeasured(
  changed: Iterable<string>,
  coverage: ReadonlyMap<string, FileCoverage>,
  sources: ReadonlySet<string>,
): string[] {
  const coveredDirectories = new Set<string>();
  for (const file of coverage.keys()) for (const directory of ancestors(file)) coveredDirectories.add(directory);
  const missing = new Set<string>();
  for (const file of changed) {
    if (coverage.has(file) || !sources.has(file)) continue;
    if (ancestors(file).some((directory) => coveredDirectories.has(directory))) missing.add(file);
  }
  return [...missing].sort();
}

/**
 * New source files the coverage report lists with lines to cover and not one of them hit:
 * code that no test loads, or that is only loaded. Files the report does not mention at all
 * are found by `findUnmeasured`.
 */
export function findUntested(
  created: Iterable<string>,
  coverage: ReadonlyMap<string, FileCoverage>,
  sources: ReadonlySet<string>,
): string[] {
  const untested = new Set<string>();
  for (const file of created) {
    const lines = coverage.get(file);
    if (lines && sources.has(file) && lines.found > 0 && lines.hit === 0) untested.add(file);
  }
  return [...untested].sort();
}

/** `src/a/b.ts` -> `src/a`, `src`. Files at the root have none. */
function ancestors(file: string): string[] {
  const parts = file.split('/').slice(0, -1);
  return parts.map((_, index) => parts.slice(0, index + 1).join('/'));
}

/** Added lines the coverage report knows about: how many there are, and the ones no test runs. */
export function patchLines(
  added: ReadonlyMap<string, number[]>,
  coverage: ReadonlyMap<string, FileCoverage>,
): { coverable: number; uncovered: Map<string, number[]> } {
  let coverable = 0;
  const uncovered = new Map<string, number[]>();
  for (const [file, lines] of added) {
    const hits = coverage.get(file)?.lineHits;
    const instrumented = hits ? lines.filter((line) => hits.has(line)) : [];
    const missed = instrumented.filter((line) => hits?.get(line) === 0);
    coverable += instrumented.length;
    if (missed.length > 0) uncovered.set(file, missed);
  }
  return { coverable, uncovered };
}

/** Coverage of the added lines (Sonar skips small changes). */
export function measurePatchCoverage(
  { coverable, uncovered }: { coverable: number; uncovered: ReadonlyMap<string, number[]> },
  minLines: number,
): PatchCoverage {
  if (coverable < minLines || coverable === 0) {
    return { status: 'skipped', reason: `only ${coverable} changed lines to cover, minimum ${minLines}` };
  }
  const covered = coverable - [...uncovered.values()].reduce((sum, lines) => sum + lines.length, 0);
  return { status: 'measured', coverable, covered, percentage: round2((covered / coverable) * 100) };
}

/** `src/a.ts:10-14, 20` per file, in path order. */
export function describeLines(lines: ReadonlyMap<string, number[]>): string[] {
  return [...lines].map(([file, numbers]) => `${file}:${lineRanges(numbers)}`).sort();
}
