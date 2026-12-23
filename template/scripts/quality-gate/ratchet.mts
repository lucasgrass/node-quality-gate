/**
 * The ratchet: `compare` lists every way a measurement is worse (or better) than a baseline,
 * and `align` makes the baseline speak only about the files the change touches.
 */
import type { Config } from './config.mts';
import { localPath, touchedFiles, type Change } from './diff.mts';
import { SCHEMA_VERSION, type Baseline, type DuplicatedBlock, type Finding, type Metrics } from './types.mts';
import { code, lineRanges, pct, shortList } from './util.mts';

/** Where the numbers of a measurement come from, for the messages. */
export type Where = {
  /** Lines of each violation, per file and rule. */
  violations: Record<string, Record<string, number[]>>;
  /** The duplicated blocks to name: the ones on lines the change adds. */
  copies: DuplicatedBlock[];
};
export type Comparison = { findings: Finding[]; improvements: string[] };
type Pair = { before: Metrics; after: Metrics; config: Config; where: Where };

export function compare(before: Metrics, after: Metrics, { config, where }: { config: Config; where: Where }): Comparison {
  const pair: Pair = { before, after, config, where };
  const result: Comparison = { findings: [], improvements: [] };
  compareCoverage(pair, result);
  for (const rule of Object.keys(config.eslint.qualityRules)) compareRule(rule, pair, result);
  compareSizes(pair, result);
  compareDuplication(pair, result);
  return result;
}

/**
 * Deleting covered code lowers the percentage without leaving anything untested, so a drop
 * counts only when more lines are uncovered than before. A baseline written by 0.1 or 0.2
 * does not have that number; there the percentage decides alone.
 */
function compareCoverage(pair: Pair, { findings, improvements }: Comparison): void {
  const [before, after, { tolerance }] = [pair.before.coverage, pair.after.coverage, pair.config.coverage];
  const change = `from ${pct(before.lines)} to ${pct(after.lines)}`;
  const grew = before.uncovered === null || after.uncovered === null || after.uncovered > before.uncovered;
  if (after.lines < before.lines - tolerance && grew) {
    const lines = before.uncovered === null ? '' : `, and lines no test runs went from ${before.uncovered} to ${after.uncovered}`;
    findings.push({ key: 'coverage', mode: 'block', text: `Lines coverage dropped ${change}${lines}`, fix: 'Test the uncovered lines of this change, or restore the tests it removed' });
  } else if (after.lines > before.lines + tolerance) {
    improvements.push(`Lines coverage improved ${change}`);
  }
}

const HINTS: Record<string, string> = {
  complexity: 'Split the function or remove branches until every piece is within the limit',
  'max-lines-per-function': 'Move steps with a name of their own into functions',
  'max-params': 'Pass related values as one object',
};

/**
 * A rule is worse when its total grows, or when a file the baseline knows has more of it.
 * New files count through the total only, so moving a function to a file of its own is not
 * a regression; `reviewBaseline` asks for the new place to be recorded.
 */
function compareRule(rule: string, { before, after, config, where }: Pair, { findings, improvements }: Comparison): void {
  const was = ruleTotal(before, rule);
  const now = ruleTotal(after, rule);
  const worse = Object.entries(after.ruleViolations).flatMap(([file, counts]) => {
    const known = before.ruleViolations[file];
    const [from, to] = [known?.[rule] ?? 0, counts[rule] ?? 0];
    return to > from && (known || now > was) ? [`${code(`${file}:${lineRanges(where.violations[file]?.[rule] ?? [])}`)} (${from} -> ${to})`] : [];
  });
  if (worse.length > 0) {
    const limit = config.eslint.qualityRules[rule];
    const label = limit === true ? rule : `${rule} (limit ${limit})`;
    const mode = config.eslint.warnOnly.includes(rule) ? 'warn' : 'block';
    const grew = now > was ? 'went from' : 'grew in one file while the total went from';
    findings.push({ key: rule, mode, text: `${label} violations ${grew} ${was} to ${now}: ${shortList(worse, '; ')}`, fix: HINTS[rule] ?? 'Fix the code the rule points at' });
  } else if (now < was) {
    improvements.push(`${rule} violations decreased from ${was} to ${now}`);
  }
}

export function ruleTotal({ ruleViolations }: Metrics, rule: string): number {
  return Object.values(ruleViolations).reduce((sum, counts) => sum + (counts[rule] ?? 0), 0);
}

function compareSizes({ before, after, config: { size: limits } }: Pair, { findings, improvements }: Comparison): void {
  for (const [file, size] of Object.entries(after.oversized)) {
    const previous = before.oversized[file];
    const grown = previous ? (['lines', 'bytes'] as const).filter((unit) => size[unit] > previous[unit]) : [];
    if (previous && grown.length === 0) continue;
    const what = previous
      ? `${code(file)} grew from ${grown.map((unit) => `${previous[unit]} to ${size[unit]} ${unit}`).join(' and from ')} while already over the limit`
      : `${code(file)} has ${size.lines} lines and ${size.bytes} bytes, over the limit of ${limits.maxLines} lines or ${limits.maxBytes} bytes`;
    findings.push({ key: `size of ${file}`, mode: limits.mode, text: what, fix: 'Move a responsibility to a file of its own' });
  }
  const [was, now] = [Object.keys(before.oversized).length, Object.keys(after.oversized).length];
  if (now < was) improvements.push(`Oversized files decreased from ${was} to ${now}`);
}

function compareDuplication({ before, after, config, where }: Pair, { findings, improvements }: Comparison): void {
  const [was, now] = [before.duplicatedFragments, after.duplicatedFragments];
  if (now > was && where.copies.length > 0) {
    const pairs = where.copies.map(({ copyOf, ...block }) => `${code(place(block))} repeats ${code(place(copyOf))}`);
    const text = `Duplicated fragments went from ${was} to ${now}: ${shortList(pairs, '; ')}`;
    findings.push({ key: 'duplication', mode: config.duplication.mode, text, fix: 'Use the existing code instead of the copy' });
  } else if (now < was) {
    improvements.push(`Duplicated fragments decreased from ${was} to ${now}`);
  }
}

function place({ file, startLine, endLine }: { file: string; startLine: number; endLine: number }): string {
  return `${file}:${startLine}-${endLine}`;
}

/** The blocks on lines the change adds, each pair once. Without a diff every block counts. */
export function freshCopies(blocks: DuplicatedBlock[], change: Change | null): DuplicatedBlock[] {
  const named = new Set<string>();
  return blocks.filter((block) => {
    const added = change === null || change.added.get(block.file)?.some((line) => line >= block.startLine && line <= block.endLine);
    if (!added || named.has(place(block))) return false;
    named.add(place(block.copyOf));
    return true;
  });
}

/**
 * The baseline as it applies to this change. A file the change does not touch cannot have been
 * made worse by it: when its numbers differ from the baseline the measurement changed (another
 * version of the gate, other settings) or an earlier change went unrecorded, and either way it
 * is not this author's to fix. With nothing changed (a run on the base branch itself) the
 * baseline is taken as it is.
 */
export function align(baseline: Baseline, current: Metrics, change: Change | null): Metrics {
  const renamed = followRenames(baseline, change);
  if (change === null || (change.files.length === 0 && baseline.schemaVersion === SCHEMA_VERSION)) return renamed;
  const touched = touchedFiles(change);
  const keep = <T,>(before: Record<string, T>, after: Record<string, T>): Record<string, T> => ({
    ...Object.fromEntries(Object.entries(before).filter(([file]) => touched.has(file))),
    ...Object.fromEntries(Object.entries(after).filter(([file]) => !touched.has(file))),
  });
  return {
    ...baseline,
    oversized: keep(renamed.oversized, current.oversized),
    ruleViolations: keep(renamed.ruleViolations, current.ruleViolations),
  };
}

/** The baseline with every file the change renames under its new name. */
export function followRenames(baseline: Metrics, change: Change | null): Metrics {
  const names = new Map<string | null, string | null>();
  if (change) for (const { path, from } of change.files) if (from !== null && from !== path) names.set(localPath(change, from), localPath(change, path));
  const move = <T,>(record: Record<string, T>): Record<string, T> =>
    Object.fromEntries(Object.entries(record).map(([file, value]) => [names.get(file) ?? file, value]));
  return { ...baseline, oversized: move(baseline.oversized), ruleViolations: move(baseline.ruleViolations) };
}
