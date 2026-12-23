/**
 * Judges the change by the rules of the base branch. The config and the baseline at the merge
 * base decide; the ones in the change are a proposal, checked for consistency, listed in the
 * report and in force once merged.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { measureChanges, type Changes } from './changes.mts';
import { BASELINE_PATH, DEFAULT_CONFIG, REPORT_DIR, configDifferences, parseConfig, type Config } from './config.mts';
import { coverageTotals, parseLcov, type FileCoverage } from './coverage.mts';
import { readChange, textBefore, touchedFiles, type Change } from './diff.mts';
import { detectDuplication } from './duplication.mts';
import { controlChanges } from './integrity.mts';
import { countViolations, excluder, oversizedFiles, readSources, runEslint } from './lint.mts';
import { align, compare, excess, followRenames, freshCopies, parseBaseline, type Comparison, type Where } from './ratchet.mts';
import type { Baseline, DuplicatedBlock, Finding, Metrics, Mode } from './types.mts';
import { shortList, toRepoPath } from './util.mts';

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
  /** The config the change was judged with. */
  config: Config;
  judgedBy: string;
  /** What the change was compared with, limited to the files it touches; null on a first run. */
  baseline: Metrics | null;
  /** The value `baseline` holds on to when coverage drops within the tolerance. */
  previous: Baseline | null;
  measured: Measurement;
  /** The same code measured with the change's own config: what its baseline has to describe. */
  proposed: Measurement;
  comparison: Comparison;
  findings: Finding[];
  changes: Changes;
  checkChanges: string[];
  /** The change improves something its baseline does not record. */
  unlocked: boolean;
  notes: string[];
};

export function evaluate(flags: Flags, cwd: string): Evaluation {
  const rules = readRules(flags, cwd);
  const { change, config, ownConfig, base, committed } = rules;
  const other = measuringPart(config) === measuringPart(ownConfig) ? null : measure(ownConfig, change, cwd);
  const now = measure(config, change, cwd);
  const proposed = other ?? now;
  const ratchet = compareBaselines(rules, now, proposed);
  const touched = touchedFiles(change);
  const unlinted = now.unlinted.filter((file) => touched.has(file) || base?.ruleViolations[file]);
  const changes = measureChanges(change, { ...now, config, unlinted });
  const listChanges = change && !rules.adopting;
  return {
    config,
    judgedBy: rules.judgedBy,
    baseline: ratchet.baseline,
    previous: base ?? committed,
    measured: base ? now : proposed,
    proposed,
    comparison: ratchet.comparison,
    findings: [...ratchet.findings, ...changes.findings],
    changes,
    checkChanges: listChanges ? [...rules.differences, ...ratchet.loosened, ...controlChanges(change, toRepoPath(gateFolder(), change.root))] : [],
    unlocked: ratchet.unlocked,
    notes: rules.notes,
  };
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
  /** The base branch has no gate yet: this is the change that adds it. */
  adopting: boolean;
  differences: string[];
  notes: string[];
};

function readRules(flags: Flags, cwd: string): Rules {
  const notes: string[] = [];
  const ownConfig = parseConfig(readIfPresent(resolve(cwd, flags.config)), flags.config, notes);
  const committed = readBaseline(cwd, flags.rewrite);
  if (committed?.schemaVersion === 1) {
    notes.push(`\`${BASELINE_PATH}\` was written by an earlier version: it has no count of uncovered lines, nor the violations a comment silenced. Run \`baseline\` and commit it.`);
  }
  const change = findChange(flags, ownConfig, cwd);
  const own = { change, config: structuredClone(ownConfig), ownConfig, base: null, committed, adopting: false, differences: [], notes };
  if (!change) return { ...own, judgedBy: `the config and baseline in this working tree (${baseRef(flags, ownConfig)} was not found, so there is no base branch to compare with)` };

  const configPath = toRepoPath(resolve(cwd, flags.config), change.root);
  const baseConfig = textBefore(change, configPath);
  const baseBaseline = textBefore(change, `${change.prefix}${BASELINE_PATH}`);
  if (baseConfig === null && baseBaseline === null) {
    return { ...own, adopting: true, judgedBy: 'the config and baseline of this change, because the base branch has none yet' };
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
  const differences = configDifferences(config, ownConfig).map((difference) => `\`${configPath}\`: ${difference} (applies after the merge)`);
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

type Ratchet = {
  baseline: Metrics | null;
  comparison: Comparison;
  findings: Finding[];
  /** What to say about the baseline in "changes how it is checked". */
  loosened: string[];
  unlocked: boolean;
};

/** The code against the baseline of the base branch, and the baseline in the change against both. */
function compareBaselines({ change, config, ownConfig, base, committed }: Rules, now: Measurement, proposed: Measurement): Ratchet {
  // A first baseline, or one for a new config, has to describe the whole repository; otherwise only the files of the change.
  const partial = base !== null && proposed === now;
  const described = committed && known(partial ? align(committed, now.metrics, change) : followRenames(committed, change), proposed);
  const own = described && compare(described, proposed.metrics, { config: ownConfig, where: proposed.where });
  const unlocked = (own?.improvements.length ?? 0) > 0;
  if (!base) {
    const comparison = own ?? { findings: [], improvements: [] };
    return { baseline: described, comparison, findings: comparison.findings, loosened: [], unlocked };
  }
  const judge = (baseline: Metrics): Comparison => compare(baseline, now.metrics, { config, where: now.where });
  const baseline = known(align(base, now.metrics, change), now);
  const comparison = judge(baseline);
  if (!committed || !own) {
    const text = `${BASELINE_PATH} was removed in this change, so it was compared with the one on the base branch`;
    const removed: Finding = { key: 'baseline', mode: 'block', text, fix: 'Restore the file' };
    return { baseline, comparison, findings: [...comparison.findings, removed], loosened: [`\`${BASELINE_PATH}\` (deleted)`], unlocked };
  }
  // By the base branch's config: a limit raised in this change does not turn a violation into an accepted one.
  const accepting = judge(known(align(committed, now.metrics, change), now));
  const { tolerance } = config.coverage;
  const slack = Math.ceil((proposed.coverableLines * tolerance) / 100);
  const padding = excess(committed, { base, measured: proposed.metrics }, { tolerance, slack });
  return { baseline, comparison, ...reviewBaseline({ comparison, own, accepting, padding, mode: config.baseline.loosening }), unlocked };
}

const NEEDS_APPROVAL = "The baseline in this change records it, and that needs someone's approval";

/**
 * The regressions, and what the baseline in the change does about them. Recording one there
 * asks for an exception: `baseline.loosening` says if it still blocks.
 */
function reviewBaseline(inputs: { comparison: Comparison; own: Comparison; accepting: Comparison; padding: string[]; mode: Mode }): Pick<Ratchet, 'findings' | 'loosened'> {
  const { comparison, own, accepting, padding, mode } = inputs;
  const key = 'baseline';
  const refused = new Set(accepting.findings.map((item) => item.key));
  const accepted = comparison.findings.filter((item) => item.mode === 'block' && !refused.has(item.key));
  const findings = comparison.findings.map((item): Finding =>
    accepted.includes(item) ? { ...item, mode, text: `Baseline loosened: ${item.text}`, fix: `${item.fix}. ${NEEDS_APPROVAL}` } : item,
  );
  if (padding.length > 0) {
    const text = `Baseline loosened: ${BASELINE_PATH} allows more than this change needs (${shortList(padding, '; ')})`;
    findings.push({ key, mode, text, fix: 'Run `baseline` to write it from the code' });
  }
  const reported = new Set(comparison.findings.map((item) => item.key));
  const stale = own.findings.filter((item) => item.mode === 'block' && !reported.has(item.key));
  if (stale.length > 0) {
    const reasons = shortList(stale.map(({ text }) => text), '; ');
    findings.push({ key, mode: 'block', text: `${BASELINE_PATH} does not describe this change: ${reasons}`, fix: 'Run `baseline` and commit it, or the base branch fails after the merge' });
  }
  return { findings, loosened: accepted.length + padding.length > 0 ? [`\`${BASELINE_PATH}\` accepts worse numbers than the one on the base branch`] : [] };
}
