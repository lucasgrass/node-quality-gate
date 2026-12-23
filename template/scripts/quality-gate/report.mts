/** Markdown report (PR comment and job summary) and GitHub Actions annotations. */
import type { Config } from './config.mts';
import { ruleTotal } from './ratchet.mts';
import type { PatchCoverage, Report } from './types.mts';
import { pct } from './util.mts';

export const MARKER = '<!-- node-quality-gate -->';
const ANNOTATION_LIMIT = 10;
/** Uncovered lines listed under the patch coverage; the JSON report has all of them. */
const LINES_SHOWN = 15;

const HOW_TO_FIX = [
  'Except where it says to run `baseline`, a fix changes the code and leaves the check as it is.',
  'To accept a worse number on purpose, run `node scripts/quality-gate/cli.mts baseline --allow-regression`, commit the file',
  'and say why in the pull request: someone who may approve the exception has to merge it.',
].join(' ');
const NOT_CHECKED = [
  'Not checked here: whether the change does what was asked and nothing else,',
  'and whether it repeats something the repository already has under another shape.',
].join(' ');

type Formatter = (value: number) => string;
const count: Formatter = (value) => String(value);

export function renderMarkdown(report: Report, config: Config): string {
  const sections = [
    title(report),
    checkChanges(report.checkChanges),
    `Judged with ${report.judgedBy}.`,
    metricsTable(report, config),
    patchLine(report.patchCoverage, config.patchCoverage),
    uncovered(report.uncoveredLines),
    list('Regressions', report.regressions),
    report.regressions.length > 0 ? HOW_TO_FIX : '',
    list('Warnings', report.warnings),
    list('Improvements', report.improvements),
    report.unlocked ? 'Run `node scripts/quality-gate/cli.mts baseline` and commit the file to lock them in.' : '',
    list('Notes', report.notes),
    `<sub>${NOT_CHECKED}<br>${report.tool}</sub>\n${MARKER}`,
  ];
  return `${sections.filter((section) => section !== '').join('\n\n')}\n`;
}

function title({ status, regressions }: Report): string {
  if (status === 'pass') return '## Quality gate ✅ passed';
  return `## Quality gate ❌ ${regressions.length} regression${regressions.length === 1 ? '' : 's'}`;
}

function checkChanges(changes: string[]): string {
  if (changes.length === 0) return '';
  return ['> [!WARNING]', '> **This pull request changes how it is checked.** Review these first:', '>', ...changes.map((change) => `> - ${change}`)].join('\n');
}

function metricsTable({ baseline, current }: Report, config: Config): string {
  const before = baseline ?? undefined;
  const rows = [
    row('Lines coverage', before?.coverage.lines, current.coverage.lines, pct),
    row('Uncovered lines', before?.coverage.uncovered ?? undefined, current.coverage.uncovered ?? 0, count),
    ...Object.keys(config.eslint.qualityRules).map((rule) => row(`\`${rule}\` violations`, before && ruleTotal(before, rule), ruleTotal(current, rule), count)),
    row('Oversized files', before && Object.keys(before.oversized).length, Object.keys(current.oversized).length, count),
    row('Duplicated fragments', before?.duplicatedFragments, current.duplicatedFragments, count),
  ];
  return ['| Metric | Baseline | Current | Δ |', '|---|---:|---:|---:|', ...rows.map((cells) => `| ${cells.join(' | ')} |`)].join('\n');
}

function patchLine(patch: PatchCoverage, options: Config['patchCoverage']): string {
  if (!options.enabled) return '';
  if (patch.status === 'skipped') return `Patch coverage: skipped (${patch.reason}).`;
  const mode = options.mode === 'block' ? 'blocking' : 'warning only';
  return `Patch coverage: **${pct(patch.percentage)}** of ${patch.coverable} changed lines (minimum ${pct(options.threshold)}, ${mode}).`;
}

/** Changed lines no test runs; listed even when the percentage passes, since each one is code nobody executed. */
function uncovered(lines: string[]): string {
  if (lines.length === 0) return '';
  const hidden = lines.length > LINES_SHOWN ? [`- and ${lines.length - LINES_SHOWN} more files, in \`reports/quality-gate.json\``] : [];
  return ['Changed lines no test runs:', '', ...lines.slice(0, LINES_SHOWN).map((line) => `- \`${line}\``), ...hidden].join('\n');
}

function list(heading: string, items: string[]): string {
  if (items.length === 0) return '';
  return `### ${heading}\n\n${items.map((item) => `- ${item}`).join('\n')}`;
}

function row(name: string, before: number | undefined, after: number, format: Formatter): string[] {
  if (before === undefined) return [name, '—', format(after), '—'];
  return [name, format(before), format(after), delta(after - before, format)];
}

function delta(difference: number, format: Formatter): string {
  if (Math.abs(difference) < 1e-9) return '—';
  return `${difference > 0 ? '+' : '-'}${format(Math.abs(difference))}`;
}

/** Workflow commands for the Actions log, within GitHub's limit of 10 per level and step. */
export function annotations(report: Report): string[] {
  const warnings = [...(report.checkChanges.length > 0 ? [`This pull request changes how it is checked: ${report.checkChanges.join('; ')}`] : []), ...report.warnings];
  const lines = [...limited('error', report.regressions), ...limited('warning', warnings)];
  if (report.unlocked) {
    const plural = report.improvements.length === 1 ? 'metric' : 'metrics';
    lines.push(command('notice', `${report.improvements.length} ${plural} improved; run the baseline command to lock them in.`));
  }
  return lines;
}

function limited(level: string, messages: string[]): string[] {
  const shown = messages.slice(0, ANNOTATION_LIMIT);
  const hidden = messages.length - shown.length;
  if (hidden > 0) shown[ANNOTATION_LIMIT - 1] = `${shown[ANNOTATION_LIMIT - 1]} (and ${hidden} more, see the job summary)`;
  return shown.map((message) => command(level, message));
}

function command(level: string, message: string): string {
  const escaped = message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  return `::${level} title=Quality gate::${escaped}`;
}

/** Cuts the text to `maxBytes`, keeping the marker so the sticky comment is still found. */
export function truncate(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const footer = `\n\n_Report truncated; the full report is in the reports artifact._\n${MARKER}\n`;
  const budget = Math.max(0, maxBytes - Buffer.byteLength(footer));
  const head = Buffer.from(text).subarray(0, budget).toString('utf8').replace(/�+$/, '');
  return `${head}${footer}`;
}
