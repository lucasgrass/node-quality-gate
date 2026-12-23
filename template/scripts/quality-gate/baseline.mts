/**
 * quality-gate.baseline.json: how it is read and written, and whether the one in a change
 * describes the code well enough for the next change to be compared with it.
 */
import type { Config } from './config.mts';
import type { Change } from './diff.mts';
import { followRenames } from './ratchet.mts';
import { SCHEMA_VERSION, type Baseline, type CoverageMetrics, type FileSize, type Metrics, type RuleCounts } from './types.mts';
import { code, isRecord, parseJson, pct, round2, sortRecord } from './util.mts';

const ROUNDING = 1e-9;

/** A number the baseline records, by the name it has in messages. `key` is the one of the finding about it. */
type Entry = { key: string; file: string | null; value: number };

export type Review = {
  /** Worse in the code than recorded: the next change to these files would be blamed for it. */
  missing: Array<{ key: string; text: string }>;
  /** The same in files this change has nothing to do with. */
  behind: string[];
  /** Recorded worse than on the base branch and in the code. */
  excess: string[];
  /** Something is better in the code than recorded. That is allowed: recording it in every change would make them all conflict. */
  unlocked: boolean;
};

export type ReviewInputs = {
  base: Baseline;
  change: Change | null;
  /** The code, and the config it was measured with. */
  measured: Metrics;
  config: Config;
  /** Whether this change answers for a file; null stands for the numbers about the whole repository. */
  answersFor: (file: string | null) => boolean;
  /** How many uncovered lines the coverage tolerance is worth. */
  slack: number;
};

/**
 * One rule for every number: what a change records lies between what the code has and what the
 * base branch recorded, or is what the code has. That is what `baseline` writes, and what is
 * left when an improvement goes unrecorded.
 */
export function reviewBaseline(committed: Baseline, { base, change, measured, config, answersFor, slack }: ReviewInputs): Review {
  const review: Review = { missing: [], behind: [], excess: [], unlocked: false };
  if (committed.schemaVersion !== SCHEMA_VERSION) review.missing.push({ key: 'baseline', text: 'it was written by an earlier version of the gate' });
  reviewCoverage([committed.coverage, base.coverage, measured.coverage], { tolerance: config.coverage.tolerance, slack }, review);
  const recorded = entries(committed);
  const before = new Map([...entries(base), ...entries(followRenames(base, change))]);
  const now = entries(measured);
  for (const [name, { key, file }] of new Map([...recorded, ...now])) {
    const [value, was, is] = [recorded.get(name)?.value ?? 0, before.get(name)?.value ?? 0, now.get(name)?.value ?? 0];
    if (value < is && blocks(key, config)) {
      const text = `${name}: ${value} recorded, ${is} in the code`;
      if (value < was || answersFor(file)) review.missing.push({ key, text });
      else review.behind.push(text);
    }
    if (value > Math.max(was, is)) review.excess.push(`${name}: ${value} recorded, ${was} on the base branch and ${is} in the code`);
    if (value > is) review.unlocked = true;
  }
  if (review.excess.length === 0) review.excess.push(...excessTotals(committed, base, measured));
  return review;
}

/** Entry by entry is not enough: a record kept in the old place and repeated in the new one leaves room for another violation. */
function excessTotals(...[committed, base, measured]: Metrics[]): string[] {
  const totals = (metrics: Metrics | undefined): Map<string, number> => {
    const sums = new Map([['oversized files', Object.keys(metrics?.oversized ?? {}).length]]);
    for (const counts of Object.values(metrics?.ruleViolations ?? {})) {
      for (const [rule, count] of Object.entries(counts)) sums.set(`${rule} violations`, (sums.get(`${rule} violations`) ?? 0) + count);
    }
    return sums;
  };
  const [was, is] = [totals(base), totals(measured)];
  return [...totals(committed)]
    .filter(([name, value]) => value > Math.max(was.get(name) ?? 0, is.get(name) ?? 0))
    .map(([name, value]) => `${name} in total: ${value} recorded, ${was.get(name) ?? 0} on the base branch and ${is.get(name) ?? 0} in the code`);
}

/** Coverage differs a little between machines, so here "the same" means within the tolerance. */
function reviewCoverage([recorded, was, is]: [CoverageMetrics, CoverageMetrics, CoverageMetrics], { tolerance, slack }: { tolerance: number; slack: number }, review: Review): void {
  if (recorded.lines > is.lines + tolerance + ROUNDING) {
    review.missing.push({ key: 'coverage', text: `lines coverage: ${pct(recorded.lines)} recorded, ${pct(is.lines)} in the code` });
  }
  // A drop inside the tolerance is not written down, or a little at a time would add up. Where only covered code
  // went away, one machine can measure it just past the tolerance and another just inside.
  const dropped = is.lines < was.lines - tolerance;
  const nearly = recorded.lines < was.lines - tolerance && (is.uncovered ?? 0) <= (was.uncovered ?? Infinity);
  const lowest = dropped || nearly ? is.lines - tolerance - ROUNDING : was.lines;
  if (recorded.lines < lowest) {
    review.excess.push(`lines coverage: ${pct(recorded.lines)} recorded, ${pct(was.lines)} on the base branch and ${pct(is.lines)} in the code`);
  }
  if (is.lines > recorded.lines + tolerance) review.unlocked = true;
  if (recorded.uncovered === null || is.uncovered === null) return;
  const text = `uncovered lines: ${recorded.uncovered} recorded, ${was.uncovered ?? 'none'} on the base branch and ${is.uncovered} in the code`;
  if (recorded.uncovered > Math.max(was.uncovered ?? 0, is.uncovered + slack)) review.excess.push(text);
  if (recorded.uncovered < Math.min(was.uncovered ?? 0, is.uncovered - slack)) review.missing.push({ key: 'coverage', text });
}

function entries({ duplicatedFragments, oversized, ruleViolations }: Metrics): Map<string, Entry> {
  const found = new Map<string, Entry>([['duplicated fragments', { key: 'duplication', file: null, value: duplicatedFragments }]]);
  for (const [file, size] of Object.entries(oversized)) {
    for (const unit of ['lines', 'bytes'] as const) found.set(`${unit} in ${code(file)}`, { key: `size of ${file}`, file, value: size[unit] });
  }
  for (const [file, counts] of Object.entries(ruleViolations)) {
    for (const [rule, value] of Object.entries(counts)) found.set(`${rule} violations in ${code(file)}`, { key: rule, file, value });
  }
  return found;
}

/** What only warns never fails a later change, so it may stay unrecorded. */
function blocks(key: string, { duplication, size, eslint }: Config): boolean {
  if (key === 'duplication') return duplication.mode === 'block';
  return key.startsWith('size of ') ? size.mode === 'block' : !eslint.warnOnly.includes(key);
}

/** The baseline to write. Coverage that dropped by less than the tolerance keeps the previous value. */
export function toBaseline(metrics: Metrics, tool: string, previous: Metrics | null = null, tolerance = 0): Baseline {
  const { lines, uncovered } = metrics.coverage;
  const before = previous?.coverage.lines ?? 0;
  return {
    schemaVersion: SCHEMA_VERSION,
    tool,
    coverage: { lines: before > lines && before - lines <= tolerance + ROUNDING ? before : round2(lines), uncovered },
    duplicatedFragments: metrics.duplicatedFragments,
    oversized: sortRecord(metrics.oversized),
    ruleViolations: sortRecord(metrics.ruleViolations),
  };
}

/** Validates a baseline read from disk or from git. Format 1, of versions 0.1 and 0.2, is still read. */
export function parseBaseline(text: string, source: string): Baseline {
  const value = parseJson(text);
  if (!isRecord(value)) throw new Error(`${source} is not a JSON object`);
  const { schemaVersion } = value;
  if (schemaVersion !== 1 && schemaVersion !== 2) {
    throw new Error(`${source} has schemaVersion ${String(schemaVersion)}; this gate reads up to ${SCHEMA_VERSION}. Upgrade the gate, or run the baseline command again.`);
  }
  const coverage = numbers(value.coverage, `${source}: coverage`, schemaVersion === 1 ? ['lines'] : ['lines', 'uncovered']);
  const fragments = schemaVersion === 1 ? numbers(value.duplication, `${source}: duplication`, ['fragments']).fragments : numbers(value, source, ['duplicatedFragments']).duplicatedFragments;
  return {
    schemaVersion,
    tool: typeof value.tool === 'string' ? value.tool : 'unknown',
    coverage: { lines: coverage.lines ?? 0, uncovered: coverage.uncovered ?? null },
    duplicatedFragments: fragments ?? 0,
    oversized: parseSizes(value.oversized, source),
    ruleViolations: parseRules(value.ruleViolations, source),
  };
}

function numbers(value: unknown, path: string, keys: readonly string[]): Record<string, number> {
  if (!isRecord(value)) throw new Error(`${path} is missing`);
  const result: Record<string, number> = {};
  for (const key of keys) {
    const entry = value[key];
    if (typeof entry !== 'number' || !Number.isFinite(entry)) throw new Error(`${path}.${key} is not a number`);
    result[key] = entry;
  }
  return result;
}

function parseSizes(value: unknown, source: string): Record<string, FileSize> {
  const sizes: Record<string, FileSize> = {};
  for (const [file, size] of Object.entries(isRecord(value) ? value : {})) {
    const parsed = numbers(size, `${source}: oversized.${file}`, ['lines', 'bytes']);
    sizes[file] = { lines: parsed.lines ?? 0, bytes: parsed.bytes ?? 0 };
  }
  return sortRecord(sizes);
}

function parseRules(value: unknown, source: string): Record<string, RuleCounts> {
  const rules: Record<string, RuleCounts> = {};
  for (const [file, counts] of Object.entries(isRecord(value) ? value : {})) {
    if (!isRecord(counts)) throw new Error(`${source}: ruleViolations.${file} is not an object`);
    rules[file] = sortRecord(numbers(counts, `${source}: ruleViolations.${file}`, Object.keys(counts)));
  }
  return sortRecord(rules);
}
