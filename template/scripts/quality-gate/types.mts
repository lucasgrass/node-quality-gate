/** Types shared by the quality gate modules. */

/** `warn` lists a finding; `block` makes it a regression, which fails the gate. */
export type Mode = 'warn' | 'block';

/** `uncovered` is null in baselines written by 0.1 and 0.2, which did not record it. */
export type CoverageMetrics = { lines: number; uncovered: number | null };
export type FileSize = { lines: number; bytes: number };
export type RuleCounts = Record<string, number>;

/** What the baseline records and `check` measures. */
export type Metrics = {
  coverage: CoverageMetrics;
  duplicatedFragments: number;
  /** Files over the size limits, keyed by path. */
  oversized: Record<string, FileSize>;
  /** Quality-rule violations per file and rule. */
  ruleViolations: Record<string, RuleCounts>;
};

export const SCHEMA_VERSION = 2;

/** No timestamp or commit on purpose: the file only changes when a number does, so merges stay quiet. */
export type Baseline = Metrics & { schemaVersion: 1 | 2; tool: string };

export type PatchCoverage =
  | { status: 'measured'; coverable: number; covered: number; percentage: number }
  | { status: 'skipped'; reason: string };

/** A dependency the change adds to a section of package.json, or points at another place; then `was` is the earlier version. */
export type NewDependency = { name: string; version: string; section: string; was: string | null };

export type CodeBlock = { file: string; startLine: number; endLine: number };
/** A block of code and one of the places that repeat it. */
export type DuplicatedBlock = CodeBlock & { copyOf: CodeBlock };

/**
 * One thing worth saying about the change: what is wrong and where, and what a correct fix
 * does. `key` names what was compared, so two comparisons can be matched.
 */
export type Finding = { key: string; mode: Mode; text: string; fix: string };

export type Report = {
  tool: string;
  status: 'pass' | 'fail';
  generatedAt: string;
  /** Whose config and baseline the change was judged with. */
  judgedBy: string;
  /** How the change alters its own checks: workflows, gate, lint, compiler and test-runner settings. */
  checkChanges: string[];
  regressions: string[];
  warnings: string[];
  improvements: string[];
  /** Some of the improvements are not in the baseline of this change yet. */
  unlocked: boolean;
  /** Things to know that are not about the change: retired config keys, rules on the base branch that cannot be read. */
  notes: string[];
  baseline: Metrics | null;
  current: Metrics;
  patchCoverage: PatchCoverage;
  /** Changed lines no test runs, as `file:10-14, 20`. */
  uncoveredLines: string[];
  /** Changed source files the coverage report does not mention. */
  unmeasuredFiles: string[];
  /** New source files the coverage report lists without a single line hit. */
  untestedFiles: string[];
  /** Source files in git that ESLint did not lint. */
  unlintedFiles: string[];
  newDependencies: NewDependency[];
  duplicatedBlocks: DuplicatedBlock[];
};
