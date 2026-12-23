import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG } from '../template/scripts/quality-gate/config.mts';
import { MARKER, annotations, renderMarkdown, truncate } from '../template/scripts/quality-gate/report.mts';
import type { Report } from '../template/scripts/quality-gate/types.mts';
import { BASELINE, CURRENT } from './fixtures.mts';

function report(overrides: Partial<Report> = {}): Report {
  return {
    tool: 'node-quality-gate 0.3.0',
    status: 'fail',
    generatedAt: '2026-10-03T12:00:00.000Z',
    judgedBy: 'the config and baseline of the base branch (abc1234)',
    checkChanges: [],
    regressions: ['worse'],
    warnings: [],
    improvements: ['better'],
    unlocked: true,
    notes: [],
    baseline: BASELINE,
    current: CURRENT,
    patchCoverage: { status: 'measured', coverable: 45, covered: 40, percentage: 88.89 },
    uncoveredLines: ['src/a.ts:10-14'],
    unmeasuredFiles: [],
    untestedFiles: [],
    unlintedFiles: [],
    newDependencies: [],
    duplicatedBlocks: [],
    ...overrides,
  };
}

test('renderMarkdown shows one table with deltas, the lists and the marker', () => {
  const markdown = renderMarkdown(report(), DEFAULT_CONFIG);
  const lines = markdown.split('\n');
  const expectedLines = [
    '## Quality gate ❌ 1 regression',
    'Judged with the config and baseline of the base branch (abc1234).',
    '| Lines coverage | 7.16% | 10.42% | +3.26% |',
    '| Uncovered lines | 900 | 870 | -30 |',
    '| `complexity` violations | 2 | 9 | +7 |',
    '| `max-params` violations | 4 | 1 | -3 |',
    '| Oversized files | 3 | 2 | -1 |',
    '| Duplicated fragments | 95 | 90 | -5 |',
    'Patch coverage: **88.89%** of 45 changed lines (minimum 80%, warning only).',
    '- `src/a.ts:10-14`',
    '### Regressions',
    '- worse',
    '### Improvements',
    'Run `node scripts/quality-gate/cli.mts baseline` and commit the file to lock them in.',
    MARKER,
  ];
  for (const expected of expectedLines) assert.ok(lines.includes(expected), `missing line: ${expected}`);
  assert.match(markdown, /A fix changes the code and leaves the check as it is\..*--allow-regression/);
  assert.match(markdown, /<sub>Not checked here: .*<br>node-quality-gate 0\.3\.0<\/sub>/);
  assert.doesNotMatch(markdown, /### (Warnings|Notes)|changes how it is checked/);
});

test('renderMarkdown puts changes to the checks before everything else', () => {
  const markdown = renderMarkdown(report({ checkChanges: ['`eslint.config.js`', '`.github/workflows/ci.yml`'] }), DEFAULT_CONFIG);
  const callout = '> [!WARNING]\n> **This pull request changes how it is checked.** Review these first:\n>\n> - `eslint.config.js`\n> - `.github/workflows/ci.yml`\n\nJudged with';
  assert.ok(markdown.startsWith(`## Quality gate ❌ 1 regression\n\n${callout}`), markdown);
});

test('renderMarkdown on a first run shows dashes and nothing to fix', () => {
  const first = report({ baseline: null, regressions: [], improvements: [], unlocked: false, status: 'pass', uncoveredLines: [], patchCoverage: { status: 'skipped', reason: 'only 3 changed lines to cover, minimum 20' } });
  const markdown = renderMarkdown(first, DEFAULT_CONFIG);
  assert.ok(markdown.startsWith('## Quality gate ✅ passed\n\nJudged with'));
  assert.ok(markdown.includes('| Lines coverage | — | 10.42% | — |'));
  assert.ok(markdown.includes('Patch coverage: skipped (only 3 changed lines to cover, minimum 20).'));
  assert.doesNotMatch(markdown, /A fix changes|lock them in|no test runs:/);
});

test('renderMarkdown caps the list of uncovered lines', () => {
  const uncoveredLines = Array.from({ length: 17 }, (_, index) => `src/${index}.ts:1`);
  const markdown = renderMarkdown(report({ uncoveredLines }), DEFAULT_CONFIG);
  assert.match(markdown, /- `src\/14\.ts:1`\n- and 2 more files, in `reports\/quality-gate\.json`/);
});

test('annotations stay within 10 per level and escape newlines', () => {
  const regressions = Array.from({ length: 12 }, (_, i) => `regression ${i + 1}`);
  const lines = annotations(report({ regressions, warnings: ['careful\nnow'], checkChanges: ['`a.yml`', '`b.yml`'] }));
  const errors = lines.filter((line) => line.startsWith('::error'));
  assert.equal(errors.length, 10);
  assert.equal(errors[0], '::error title=Quality gate::regression 1');
  assert.equal(errors[9], '::error title=Quality gate::regression 10 (and 2 more, see the job summary)');
  assert.deepEqual(lines.filter((line) => line.startsWith('::warning')), [
    '::warning title=Quality gate::This pull request changes how it is checked: `a.yml`; `b.yml`',
    '::warning title=Quality gate::careful%0Anow',
  ]);
  assert.deepEqual(lines.filter((line) => line.startsWith('::notice')), [
    '::notice title=Quality gate::1 metric improved; run the baseline command to lock them in.',
  ]);
  assert.ok(!annotations(report({ unlocked: false })).some((line) => line.startsWith('::notice')), 'already locked in');
});

test('truncate keeps the text under the limit and ends with the marker', () => {
  const text = `${'é'.repeat(1000)}\n${MARKER}\n`;
  assert.equal(truncate(text, 10_000), text);
  const cut = truncate(text, 500);
  assert.ok(Buffer.byteLength(cut) <= 500);
  assert.ok(cut.endsWith(`${MARKER}\n`));
  assert.ok(cut.includes('Report truncated'));
  assert.ok(!cut.includes('�'));
});
