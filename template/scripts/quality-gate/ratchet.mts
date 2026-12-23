/**
 * The ratchet: `compare` lists every way a measurement is worse (or better) than a baseline,
 * `align` makes the baseline speak only about the files the change touches, and
 * `parseBaseline`/`toBaseline` read and write quality-gate.baseline.json. Pure functions only.
 */
import type { Config } from './config.mts';
import { localPath, touchedFiles, type Change } from './diff.mts';
import type { Baseline, DuplicatedBlock, FileSize, Finding, Metrics, RuleCounts } from './types.mts';
import { isRecord, lineRanges, parseJson, pct, round2, shortList, sortRecord } from './util.mts';

export const SCHEMA_VERSION = 2;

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
 * New and renamed-from-nowhere files count through the total only, so moving a function to
 * a file of its own is free.
 */
function compareRule(rule: string, { before, after, config, where }: Pair, { findings, improvements }: Comparison): void {
  const was = ruleTotal(before, rule);
  const now = ruleTotal(after, rule);
  const worse = Object.entries(after.ruleViolations).flatMap(([file, counts]) => {
    const known = before.ruleViolations[file];
    const [from, to] = [known?.[rule] ?? 0, counts[rule] ?? 0];
    return to > from && (known || now > was) ? [`${file}:${lineRanges(where.violations[file]?.[rule] ?? [])} (${from} -> ${to})`] : [];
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
      ? `${file} grew from ${grown.map((unit) => `${previous[unit]} to ${size[unit]} ${unit}`).join(' and from ')} while already over the limit`
      : `${file} has ${size.lines} lines and ${size.bytes} bytes, over the limit of ${limits.maxLines} lines or ${limits.maxBytes} bytes`;
    findings.push({ key: `size of ${file}`, mode: limits.mode, text: what, fix: 'Move a responsibility to a file of its own' });
  }
  const [was, now] = [Object.keys(before.oversized).length, Object.keys(after.oversized).length];
  if (now < was) improvements.push(`Oversized files decreased from ${was} to ${now}`);
}

function compareDuplication({ before, after, config, where }: Pair, { findings, improvements }: Comparison): void {
  const [was, now] = [before.duplicatedFragments, after.duplicatedFragments];
  if (now > was && where.copies.length > 0) {
    const pairs = where.copies.map(({ copyOf, ...block }) => `${place(block)} repeats ${place(copyOf)}`);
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

/**
 * What a baseline written in this change allows beyond both the base branch's and the code
 * itself. Running `baseline` never produces that; editing the file by hand, or fixing the code
 * after recording it, does. `slack` is how many uncovered lines the coverage tolerance is worth.
 */
export function excess(proposed: Metrics, { base, measured }: { base: Metrics; measured: Metrics }, { tolerance, slack }: { tolerance: number; slack: number }): string[] {
  const found: string[] = [];
  const check = (name: string, allowed: number, limit: number): void => {
    if (allowed > limit) found.push(`${name}: ${allowed}, where ${limit} is enough`);
  };
  // Coverage differs a little between machines. The allowance is on the code's number and not on the baseline's, or it would add up.
  if (proposed.coverage.lines < Math.min(base.coverage.lines, measured.coverage.lines - tolerance)) {
    found.push(`lines coverage: ${pct(proposed.coverage.lines)}, where the code has ${pct(measured.coverage.lines)}`);
  }
  check('uncovered lines', proposed.coverage.uncovered ?? 0, Math.max(base.coverage.uncovered ?? 0, (measured.coverage.uncovered ?? 0) + slack));
  check('duplicated fragments', proposed.duplicatedFragments, Math.max(base.duplicatedFragments, measured.duplicatedFragments));
  const most = (read: (metrics: Metrics) => number | undefined): number => Math.max(read(base) ?? 0, read(measured) ?? 0);
  for (const [file, size] of Object.entries(proposed.oversized)) {
    for (const unit of ['lines', 'bytes'] as const) check(`${unit} in ${file}`, size[unit], most(({ oversized }) => oversized[file]?.[unit]));
  }
  for (const [file, counts] of Object.entries(proposed.ruleViolations)) {
    for (const [rule, count] of Object.entries(counts)) check(`${rule} violations in ${file}`, count, most(({ ruleViolations }) => ruleViolations[file]?.[rule]));
  }
  return found;
}

// --- Baseline file -----------------------------------------------------------

/**
 * The baseline to write. Coverage that is lower than the previous one by less than the
 * tolerance keeps the previous value, so rewriting the file cannot walk the bar down.
 */
export function toBaseline(metrics: Metrics, tool: string, held: { previous: Metrics | null; tolerance: number } = { previous: null, tolerance: 0 }): Baseline {
  const previous = held.previous?.coverage.lines ?? 0;
  const { lines, uncovered } = metrics.coverage;
  return {
    schemaVersion: SCHEMA_VERSION,
    tool,
    coverage: { lines: previous > lines && previous - lines <= held.tolerance + 1e-9 ? previous : round2(lines), uncovered },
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
