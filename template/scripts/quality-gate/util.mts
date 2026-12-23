/** Small helpers shared by the quality gate modules. */
import { spawnSync } from 'node:child_process';
import { isAbsolute, relative } from 'node:path';

const LIST_SHOWN = 5;
export const MAX_OUTPUT = 256 * 1024 * 1024;

/** Repository-relative POSIX path: the form used in reports and in the baseline. */
export function toRepoPath(path: string, cwd: string): string {
  const relativePath = isAbsolute(path) ? relative(cwd, path) : path;
  return relativePath.split('\\').join('/').replace(/^\.\//, '');
}

export function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** "7.16%", "2.2%": at most two decimals, trailing zeros dropped. */
export function pct(value: number): string {
  return `${round2(value)}%`;
}

export function sortRecord<T>(record: Record<string, T>): Record<string, T> {
  const entries = Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(entries);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The parsed text, or null when it is missing or not JSON. A byte order mark is skipped, as npm does. */
export function parseJson(text: string | null): unknown {
  if (text === null) return null;
  try {
    return JSON.parse(text.replace(/^\uFEFF/, '')) as unknown;
  } catch {
    return null;
  }
}

/** Markdown code, so a name like `__tests__` is printed as it is. */
export function code(text: string): string {
  return `\`${text.replaceAll('`', "'")}\``;
}

/** The first few items, and how many were left out. */
export function shortList(items: string[], separator = ', '): string {
  const hidden = items.length > LIST_SHOWN ? ` and ${items.length - LIST_SHOWN} more` : '';
  return `${items.slice(0, LIST_SHOWN).join(separator)}${hidden}`;
}

/** Line numbers as ranges: `[1, 2, 3, 7]` -> "1-3, 7". */
export function lineRanges(lines: number[]): string {
  const ranges: Array<[number, number]> = [];
  for (const line of [...new Set(lines)].sort((a, b) => a - b)) {
    const last = ranges.at(-1);
    if (last && line === last[1] + 1) last[1] = line;
    else ranges.push([line, line]);
  }
  return ranges.map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`)).join(', ');
}

/** Runs git and returns stdout, or null when the command fails (unknown ref, not a repository...). */
export function git(args: string[], cwd: string): string | null {
  const result = spawnSync('git', ['-c', 'core.quotePath=false', ...args], { cwd, encoding: 'utf8', maxBuffer: MAX_OUTPUT });
  return result.status === 0 ? result.stdout : null;
}

/** The entries of a NUL-separated git listing (`-z`). */
export function gitList(args: string[], cwd: string): string[] | null {
  return git(args, cwd)?.split('\0').filter((entry) => entry !== '') ?? null;
}
