/**
 * Judges the change by the rules of the base branch. The config and the baseline at the merge
 * base decide; the ones in the change are a proposal, checked for consistency, listed in the
 * report and in force once merged.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseBaseline, reviewBaseline, type Review } from './baseline.mts';
import { measureChanges } from './changes.mts';
import { BASELINE_PATH, DEFAULT_CONFIG, REPORT_DIR, configDifferences, parseConfig, type Config } from './config.mts';
import { coverageTotals, parseLcov, type FileCoverage } from './coverage.mts';
import { readChange, textBefore, touchedFiles, type Change } from './diff.mts';
import { detectDuplication } from './duplication.mts';
import { controlChanges } from './integrity.mts';
import { countViolations, excluder, oversizedFiles, readSources, runEslint } from './lint.mts';
import { align, compare, freshCopies, type Comparison, type Where } from './ratchet.mts';
import { SCHEMA_VERSION, type Baseline, type DuplicatedBlock, type Finding, type Metrics, type Mode, type Report } from './types.mts';
import { code, shortList, toRepoPath } from './util.mts';

/** `rewrite` is set by the `baseline` command: the file it is about to replace may be unreadable. */
export type Flags = { config: string; base: string | undefined; rewrite?: boolean };

type Measurement = {
  metrics: Metrics;
  where: Where;
  blocks: DuplicatedBlock[];
  coverage: Map<string, FileCoverage>;
  coverableLines: number;
  sources: Set<string>;
  /** Source files ESLint did not lint. */
  unlinted: string[];
  excluded: (file: string) => boolean;
};

export type Evaluation = {
  report: Omit<Report, 'tool' | 'generatedAt'>;
  /** The config the change was judged with. */
  config: Config;
  comparison: Comparison;
  /** What `baseline` writes: the code measured with the change's own config, and the value to hold when coverage drops within the tolerance. */
  proposed: Metrics;
  previous: Baseline | null;
};

export function evaluate(flags: Flags, cwd: string): Evaluation {
  const rules = readRules(flags, cwd);
  const { change, config, ownConfig, base, committed } = rules;
  const other = measuringPart(config) === measuringPart(ownConfig) ? null : measure(ownConfig, change, cwd);
  const now = measure(config, change, cwd);
  const proposed = other ?? now;
  const { findings, loosened, comparison, ...ratchet } = compareBaselines(rules, now, proposed);
  const touched = touchedFiles(change);
  const unlinted = now.unlinted.filter((file) => touched.has(file) || base?.ruleViolations[file]);
  const { findings: more, ...changes } = measureChanges(change, { ...now, config, unlinted });
  const texts = (mode: Mode): string[] => [...findings, ...more].filter((item) => item.mode === mode).map(({ text, fix }) => (fix === '' ? text : `${text}. ${fix}`));
  const regressions = texts('block');
  const lowered = loosened ? [`${code(BASELINE_PATH)} ${committed ? 'accepts worse numbers than the one on the base branch' : '(deleted)'}`] : [];
  const measured = base ? now : proposed;
  const report: Evaluation['report'] = {
    status: regressions.length === 0 ? 'pass' : 'fail',
    judgedBy: rules.judgedBy,
    checkChanges: change ? [...rules.differences, ...lowered, ...controlChanges(change, toRepoPath(gateFolder(), change.root), rules.adopting)] : [],
    regressions,
    warnings: texts('warn'),
    improvements: comparison.improvements,
    notes: rules.notes,
    current: measured.metrics,
    unlintedFiles: measured.unlinted,
    duplicatedBlocks: measured.blocks,
    ...ratchet,
    ...changes,
  };
  return { report, config, comparison, proposed: proposed.metrics, previous: base ?? committed };
}

// --- Rules -------------------------------------------------------------------

type Rules = {
  change: Change | null;
  config: Config;
  ownConfig: Config;
  /** The baseline at the merge base, and the one in the change. */
  base: Baseline | null;
  committed: Baseline | null;
  judgedBy: string;
  /** The base branch has no gate in this folder: this is the change that adds it, or moves it here. */
  adopting: boolean;
  differences: string[];
  notes: string[];
};

function readRules(flags: Flags, cwd: string): Rules {
  const notes: string[] = [];
  const ownConfig = parseConfig(readIfPresent(resolve(cwd, flags.config)), flags.config, notes);
  const committed = readBaseline(cwd, flags.rewrite);
  const change = findChange(flags, ownConfig, cwd);
  const own = { change, config: structuredClone(ownConfig), ownConfig, base: null, committed, adopting: false, differences: [], notes };
  if (!change) return { ...own, judgedBy: `the config and baseline in this working tree (${baseRef(flags, ownConfig)} was not found, so there is no base branch to compare with)` };

  const configPath = toRepoPath(resolve(cwd, flags.config), change.root);
  const baseConfig = textBefore(change, configPath);
  const baseBaseline = textBefore(change, `${change.prefix}${BASELINE_PATH}`);
  if (baseConfig === null && baseBaseline === null) {
    return { ...own, adopting: true, judgedBy: 'the config and baseline of this change, because the base branch has none here' };
  }
  /** Only a base branch whose own gate is already broken gets here with something unreadable. */
  const orOwn = <T,>(read: () => T, fallback: T, what: string): T => {
    try {
      return read();
    } catch (error) {
      notes.push(`The ${what} on the base branch cannot be read, so the one in this change was used: ${(error as Error).message}`);
      return fallback;
    }
  };
  // A base branch with a baseline and no config runs on the defaults, and a change that adds a config proposes one.
  const config = orOwn(() => parseConfig(baseConfig, configPath), structuredClone(ownConfig), 'config');
  const base = orOwn(() => (baseBaseline === null ? null : parseBaseline(baseBaseline, BASELINE_PATH)), null, 'baseline');
  const differences = configDifferences(config, ownConfig).map((difference) => `${code(configPath)}: ${code(difference)} (applies after the merge)`);
  // The report may move along with the test setup; where it is read from does not change what is asked of it.
  if (!existsSync(resolve(cwd, config.coverage.lcov))) config.coverage.lcov = ownConfig.coverage.lcov;
  const branch = `the base branch (${change.mergeBase.slice(0, 7)})`;
  return { ...own, config, base, differences, judgedBy: base ? `the config and baseline of ${branch}` : `the config of ${branch} and the baseline of this change` };
}

function readIfPresent(file: string): string | null {
  return existsSync(file) ? readFileSync(file, 'utf8') : null;
}

export function readBaseline(cwd: string, tolerant = false): Baseline | null {
  const text = readIfPresent(resolve(cwd, BASELINE_PATH));
  try {
    return text === null ? null : parseBaseline(text, BASELINE_PATH);
  } catch (error) {
    if (tolerant) return null;
    throw error;
  }
}

/** The base ref for this run: `--base`, the branch the pull request targets, or the one in the config. */
export function baseRef(flags: Flags, config: Config = DEFAULT_CONFIG): string {
  const target = process.env.GITHUB_BASE_REF;
  return flags.base || (target ? `origin/${target}` : config.patchCoverage.baseRef);
}

/** Without the base branch a change is judged by its own rules, so in CI, or with an explicit `--base`, that is an error. */
function findChange(flags: Flags, config: Config, cwd: string): Change | null {
  const ref = baseRef(flags, config);
  const change = readChange(ref, cwd);
  if (!change && (flags.base || process.env.GITHUB_BASE_REF)) {
    throw new Error(`no merge base with ${ref}: fetch it with its history (in the workflow, "fetch-depth: 0" in actions/checkout)`);
  }
  return change;
}

// --- Measuring ---------------------------------------------------------------

/** The settings that decide what is counted. When they change, the change's baseline has to be written with the new ones. */
function measuringPart({ eslint, size, duplication, exclude }: Config): string {
  return JSON.stringify([eslint.args, eslint.qualityRules, size.maxLines, size.maxBytes, duplication.minLines, duplication.minTokens, exclude]);
}

function measure(config: Config, change: Change | null, cwd: string): Measurement {
  const { lcov } = config.coverage;
  const report = readIfPresent(resolve(cwd, lcov));
  if (report === null) throw new Error(`coverage report not found at ${lcov}; run the tests with the lcov reporter first`);
  const coverage = parseLcov(report, cwd);
  if (coverage.size === 0) throw new Error(`${lcov} lists no file, so there is no coverage to compare. Check the test run and its coverage settings`);
  const lint = runEslint(config.eslint, resolve(cwd, REPORT_DIR, 'eslint.json'), cwd);
  // The gate leaves its own folder out of an adopter's numbers; QG_INCLUDE_SELF is for the gate's own repository.
  const own = process.env.QG_INCLUDE_SELF ? [] : [`${toRepoPath(gateFolder(), cwd)}/**`];
  const excluded = excluder([...config.exclude, ...own]);
  const seen = new Set(lint.files);
  const sources = readSources(seen, excluded, cwd);
  const unlinted = [...sources.keys()].filter((file) => !seen.has(file));
  if (sources.size === unlinted.length) {
    throw new Error(`nothing was analysed: ESLint linted none of the ${sources.size} source files "exclude" leaves in. Check eslint.args, the ESLint config and "exclude"`);
  }
  const violations = countViolations(lint.messages, Object.keys(config.eslint.qualityRules), sources);
  const { lines, uncovered, total } = coverageTotals(coverage.values());
  const blocks = detectDuplication(sources, config.duplication);
  return {
    metrics: {
      coverage: { lines, uncovered },
      duplicatedFragments: blocks.length,
      oversized: oversizedFiles(sources, config.size),
      ruleViolations: violations.perFile,
    },
    where: { violations: violations.lines, copies: freshCopies(blocks, change) },
    blocks,
    coverage,
    coverableLines: total,
    sources: new Set(sources.keys()),
    unlinted,
    excluded,
  };
}

function gateFolder(): string {
  return dirname(fileURLToPath(import.meta.url));
}

/** A file ESLint no longer reads has no violations to compare; left in, it would look like an improvement. */
function known(baseline: Metrics, { unlinted }: Measurement): Metrics {
  const hidden = new Set(unlinted);
  return { ...baseline, ruleViolations: Object.fromEntries(Object.entries(baseline.ruleViolations).filter(([file]) => !hidden.has(file))) };
}

// --- Baselines ---------------------------------------------------------------

/** Files that change the numbers of code the change does not touch: what is linted, by which version, with which plugins. */
const MEASURING = /(^|\/)(eslint\.config\.[cm]?[jt]s|\.eslintrc(\.\w+)?|\.eslintignore|package\.json|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/;
const NEEDS_APPROVAL = "The baseline in this change records it, and that needs someone's approval";

/** `loosened`: the baseline in the change accepts something worse than the one on the base branch. */
type Ratchet = Pick<Report, 'baseline' | 'unlocked'> & { comparison: Comparison; findings: Finding[]; loosened: boolean };

/** The code against the baseline of the base branch, and then the baseline in the change against both. */
function compareBaselines({ change, config, ownConfig, base, committed }: Rules, now: Measurement, proposed: Measurement): Ratchet {
  const reference = base ?? committed;
  if (!reference) return { baseline: null, comparison: { findings: [], improvements: [] }, findings: [], loosened: false, unlocked: false };
  // With no baseline on the base branch, the one in the change is what has to hold, by its own config.
  const [measured, rules] = base ? [now, config] : [proposed, ownConfig];
  const baseline = known(align(reference, measured.metrics, base && change), measured);
  const comparison = compare(baseline, measured.metrics, { config: rules, where: measured.where });
  const file = code(BASELINE_PATH);
  if (!committed) {
    const removed: Finding = { key: 'baseline', mode: 'block', text: `${file} was removed in this change, so it was compared with the one on the base branch`, fix: 'Restore the file' };
    return { baseline, comparison, findings: [...comparison.findings, removed], loosened: true, unlocked: false };
  }
  const touched = touchedFiles(change);
  // On the base branch itself, and where the measuring changed, every file counts and not only the ones touched.
  const remeasured = proposed !== now || committed.schemaVersion !== SCHEMA_VERSION || change?.files.some(({ path }) => MEASURING.test(path));
  // A check that starts to block does so for what is already there, too.
  const modes = ({ eslint, size, duplication }: Config): string => JSON.stringify([eslint.warnOnly, size.mode, duplication.mode]);
  const all = !base || !change || change.files.length === 0 || remeasured || modes(config) !== modes(ownConfig);
  const review = (by: Config, { metrics, coverableLines }: Measurement): Review =>
    reviewBaseline(committed, {
      base: reference,
      change,
      measured: metrics,
      config: by,
      answersFor: (name) => all || name === null || touched.has(name),
      slack: Math.ceil((coverableLines * by.coverage.tolerance) / 100),
    });
  const { missing, behind, excess, unlocked } = review(ownConfig, proposed);
  // By the base branch's config: a limit raised or a check relaxed in this change does not turn a violation into an accepted one.
  const unrecorded = new Set(review(config, now).missing.map(({ key }) => key));
  const accepted = comparison.findings.filter((item) => item.mode === 'block' && !unrecorded.has(item.key));
  const mode = config.baseline.loosening;
  const findings = comparison.findings.map((item): Finding =>
    accepted.includes(item) ? { ...item, mode, text: `Baseline loosened: ${item.text}`, fix: `${item.fix}. ${NEEDS_APPROVAL}` } : item,
  );
  const add = (severity: Mode, text: string, details: string[], fix: string): void => {
    if (details.length > 0) findings.push({ key: 'baseline', mode: severity, text: `${text} (${shortList(details, '; ')})`, fix });
  };
  const reported = new Set(comparison.findings.map(({ key }) => key));
  add(mode, `Baseline loosened: ${file} allows more than this change needs`, excess, 'Run `baseline` to write it from the code');
  const stale = missing.filter(({ key }) => !reported.has(key)).map(({ text }) => text);
  add('block', `${file} does not describe the code of this change`, stale, 'Run `baseline` and commit the file, or the next pull request is blamed for it');
  add('warn', `${file} is behind the code in files this change does not touch`, behind, 'Run `baseline` in a pull request of its own');
  return { baseline, comparison, findings, loosened: accepted.length + excess.length > 0, unlocked: unlocked && comparison.improvements.length > 0 };
}
