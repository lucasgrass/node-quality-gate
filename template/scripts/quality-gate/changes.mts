/**
 * What the change itself did, read from its diff and not from the baseline: coverage of the
 * changed lines, new files without tests, new dependencies, tests, type escapes, lockfile.
 */
import type { Config } from './config.mts';
import { describeLines, findUnmeasured, findUntested, measurePatchCoverage, patchLines, type FileCoverage } from './coverage.mts';
import { localPath, textAfter, textBefore, type Change } from './diff.mts';
import { testChanges, typeEscapeGrowth } from './integrity.mts';
import { excluder } from './lint.mts';
import { lockfileProblems } from './lockfile.mts';
import type { Finding, NewDependency, PatchCoverage, Report } from './types.mts';
import { code, isRecord, parseJson, pct, shortList } from './util.mts';

export type Changes = { findings: Finding[] } & Pick<Report, 'patchCoverage' | 'uncoveredLines' | 'unmeasuredFiles' | 'untestedFiles' | 'newDependencies'>;

export type ChangeInputs = {
  config: Config;
  coverage: Map<string, FileCoverage>;
  /** Source files of the repository that are not excluded. */
  sources: ReadonlySet<string>;
  /** The ones ESLint did not lint, and either the change touches or the baseline knows. */
  unlinted: string[];
  excluded: (file: string) => boolean;
};

const skipped = (reason: string): PatchCoverage => ({ status: 'skipped', reason });

export function measureChanges(change: Change | null, inputs: ChangeInputs): Changes {
  if (!change) return { findings: [], patchCoverage: skipped('the base branch was not found'), uncoveredLines: [], unmeasuredFiles: [], untestedFiles: [], newDependencies: [] };
  const { config, coverage, sources } = inputs;
  const lines = patchLines(change.added, coverage);
  const patchCoverage = config.patchCoverage.enabled ? measurePatchCoverage(lines, config.patchCoverage.minLines) : skipped('disabled in the config');
  const uncoveredLines = config.patchCoverage.enabled ? describeLines(lines.uncovered) : [];
  const changed = [...change.added].filter(([, added]) => added.length > 0).map(([file]) => file);
  const unmeasuredFiles = config.patchCoverage.enabled ? findUnmeasured(changed, coverage, sources) : [];
  const created = change.files.filter(({ from }) => from === null).map(({ path }) => localPath(change, path) ?? '');
  const untestedFiles = config.untestedFiles.enabled ? findUntested(created, coverage, sources) : [];
  const dependencies = config.newDependencies.enabled ? readDependencies(change, config.newDependencies.sections) : [];
  const findings = [
    patchFinding(patchCoverage, uncoveredLines, config.patchCoverage),
    finding('warn', 'unmeasured files', unmeasuredText(unmeasuredFiles)),
    finding('warn', 'unlinted files', unlintedText(inputs.unlinted)),
    finding(config.untestedFiles.mode, 'untested files', untestedText(untestedFiles)),
    ...dependencyFindings(dependencies, config.newDependencies.mode),
    ...testFindings(change, config.tests),
    typeEscapeFinding(change, config.typeEscapes, inputs.excluded),
    ...(config.lockfile.enabled ? lockfileProblems(change, (path) => inputs.excluded(localPath(change, path) ?? '')).map((text) => finding(config.lockfile.mode, 'lockfile', text)) : []),
  ];
  return { findings: findings.filter((item): item is Finding => item !== null), patchCoverage, uncoveredLines, unmeasuredFiles, untestedFiles, newDependencies: dependencies ?? [] };
}

/** The texts of this file carry their own fix, when there is one to name. */
function finding(mode: Finding['mode'], key: string, text: string | null): Finding | null {
  return text === null ? null : { key, mode, text, fix: '' };
}

function files(count: number, singular: string, plural: string): string {
  return count === 1 ? `1 ${singular}` : `${count} ${plural}`;
}

function patchFinding(patch: PatchCoverage, uncovered: string[], { mode, threshold }: Config['patchCoverage']): Finding | null {
  if (patch.status === 'skipped' || patch.percentage >= threshold) return null;
  const share = `${patch.covered} of ${patch.coverable} changed lines covered`;
  return finding(mode, 'patch coverage', `Patch coverage ${pct(patch.percentage)} is below the minimum of ${pct(threshold)} (${share}). No test runs ${shortList(uncovered.map(code), '; ')}`);
}

/** Changed source files missing from the coverage report: their lines count for nothing in patch coverage. */
function unmeasuredText(names: string[]): string | null {
  if (names.length === 0) return null;
  const subject = files(names.length, 'changed file is', 'changed files are');
  return `${subject} missing from the coverage report, so the new lines were not measured: ${shortList(names.map(code))}. Add them to your test runner's coverage "include" if they contain code`;
}

function unlintedText(names: string[]): string | null {
  if (names.length === 0) return null;
  const subject = files(names.length, 'source file was', 'source files were');
  const advice = 'Lint them, or add them to "exclude" in the gate\'s config if they are generated';
  return `${subject} not linted (ignored by ESLint, or not parsed), so the quality rules say nothing about them: ${shortList(names.map(code))}. ${advice}`;
}

/** New source files the coverage report lists without a single line hit. */
function untestedText(names: string[]): string | null {
  if (names.length === 0) return null;
  return `${files(names.length, 'new file has', 'new files have')} no line covered by a test: ${shortList(names.map(code))}`;
}

/** Each new dependency is code nobody in the repository wrote or reviewed, and so is a known one that comes from another place. */
function dependencyFindings(dependencies: NewDependency[] | null, mode: Finding['mode']): Array<Finding | null> {
  const key = 'new dependencies';
  if (dependencies === null) return [finding('warn', key, '`package.json` cannot be parsed, so its dependencies were not compared')];
  const describe = ({ name, version, section, was }: NewDependency): string => `${code(`${name}@${version}`)} (${section}${was === null ? '' : `, was ${code(was)}`})`;
  const [added, moved] = [dependencies.filter(({ was }) => was === null), dependencies.filter(({ was }) => was !== null)];
  const where = files(moved.length, 'dependency in `package.json` now comes from another place', 'dependencies in `package.json` now come from another place');
  return [
    finding(mode, key, added.length === 0 ? null : `${files(added.length, 'new dependency', 'new dependencies')} in \`package.json\`: ${shortList(added.map(describe))}. Confirm each one is needed and is the package you meant`),
    finding(mode, key, moved.length === 0 ? null : `${where}: ${shortList(moved.map(describe))}. Confirm it is the package you meant`),
  ];
}

function testFindings(change: Change, options: Config['tests']): Array<Finding | null> {
  if (!options.enabled) return [];
  const { only, skipped: skips, rewritten } = testChanges(change, excluder(options.files));
  return [
    only.length === 0 ? null : finding(options.only, 'focused tests', `Focused tests, which keep every other test from running: ${shortList(only, '; ')}. Remove the \`.only\``),
    skips.length === 0 ? null : finding(options.skipped, 'skipped tests', `Tests skipped by this change: ${shortList(skips, '; ')}. Fix them, or say in the pull request why they can wait`),
    rewritten.length === 0
      ? null
      : finding(options.changed, 'existing tests', `Existing tests lost lines: ${shortList(rewritten)}. They are evidence this change did not write; check they still demand what they did`),
  ];
}

function typeEscapeFinding(change: Change, options: Config['typeEscapes'], excluded: (file: string) => boolean): Finding | null {
  const growth = options.enabled ? typeEscapeGrowth(change, excluded) : null;
  if (!growth) return null;
  const { before, after, where } = growth;
  const what = 'Type escapes (`any`, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`)';
  const text = `${what} went from ${before} to ${after} in the changed files: ${shortList(where, '; ')}. Write the real type, or \`unknown\` and narrow it`;
  return finding(options.mode, 'type escapes', text);
}

/** package.json in the working tree against the one at the merge base. Null when either is there and cannot be parsed. */
function readDependencies(change: Change, sections: string[]): NewDependency[] | null {
  const texts = [textBefore, textAfter].map((read) => read(change, `${change.prefix}package.json`));
  if (texts.includes(null)) return [];
  const [before, after] = texts.map(parseJson);
  return before === null || after === null ? null : compareDependencies(before, after, sections);
}

/**
 * Names in a section of `after` that the same section of `before` does not have, and known
 * names that now point at another package, repository, URL or folder. A new version of a
 * known dependency is not reported; one moved to another section is.
 */
export function compareDependencies(before: unknown, after: unknown, sections: string[]): NewDependency[] {
  return sections.flatMap((section) => {
    const previous = dependencySection(before, section);
    return Object.entries(dependencySection(after, section))
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .flatMap(([name, spec]): NewDependency[] => {
        const [version, was] = [String(spec), Object.hasOwn(previous, name) ? String(previous[name]) : null];
        return was === null || (place(version) !== '' && place(version) !== place(was)) ? [{ name, version, section, was }] : [];
      });
  });
}

/** Where a version other than a range points, without the version or commit: `npm:other`, `github:me/lib`, `file:../lib`. */
function place(spec: string): string {
  if (!/[:/]/.test(spec) || /^(workspace|catalog):/.test(spec)) return '';
  return spec.startsWith('npm:') ? spec.replace(/(?<=:.+)@.*$/, '') : spec.replace(/#.*$/, '');
}

function dependencySection(manifest: unknown, section: string): Record<string, unknown> {
  const value = isRecord(manifest) ? manifest[section] : undefined;
  return isRecord(value) ? value : {};
}
