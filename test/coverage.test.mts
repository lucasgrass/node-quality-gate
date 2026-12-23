import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  coverageTotals,
  describeLines,
  measurePatchCoverage,
  parseLcov,
  patchLines,
  unmeasuredFiles,
  untestedFiles,
} from '../template/scripts/quality-gate/coverage.mts';

const CWD = '/repo';
const LCOV = `TN:
SF:/repo/src/a.ts
FN:1,foo
FNDA:1,foo
FNF:2
FNH:1
DA:1,1
DA:2,0
DA:3,4
BRF:4
BRH:1
LF:3
LH:2
end_of_record
SF:src/b.ts
DA:10,0
DA:11,2
end_of_record
`;

test('parseLcov keys files by repository path and reads the summary records', () => {
  const files = parseLcov(LCOV, CWD);
  assert.deepEqual([...files.keys()], ['src/a.ts', 'src/b.ts']);
  const a = files.get('src/a.ts');
  assert.ok(a);
  assert.equal(a.found, 3);
  assert.equal(a.hit, 2);
  assert.equal(a.lineHits.get(3), 4);
});

test('parseLcov derives LF/LH from DA records when the summary is missing', () => {
  const b = parseLcov(LCOV, CWD).get('src/b.ts');
  assert.ok(b);
  assert.equal(b.found, 2);
  assert.equal(b.hit, 1);
});

test('coverageTotals aggregates files and treats nothing-to-cover as 100%', () => {
  const totals = coverageTotals(parseLcov(LCOV, CWD).values());
  assert.deepEqual(totals, { lines: 60, uncovered: 2, total: 5 });
  assert.deepEqual(coverageTotals([]), { lines: 100, uncovered: 0, total: 0 });
});

test('patch coverage counts only instrumented added lines, names the missed ones and skips small changes', () => {
  const added = new Map([
    ['src/a.ts', [1, 2, 3, 4]],
    ['src/b.ts', [10, 11]],
    ['docs/readme.md', [1]],
  ]);
  const lines = patchLines(added, parseLcov(LCOV, CWD));
  assert.deepEqual(describeLines(lines.uncovered), ['src/a.ts:2', 'src/b.ts:10']);
  assert.deepEqual(measurePatchCoverage(lines, 1), { status: 'measured', coverable: 5, covered: 3, percentage: 60 });
  assert.deepEqual(measurePatchCoverage(lines, 20), { status: 'skipped', reason: 'only 5 changed lines to cover, minimum 20' });
  assert.equal(measurePatchCoverage({ coverable: 0, uncovered: new Map() }, 0).status, 'skipped');
});

test('describeLines joins consecutive lines', () => {
  assert.deepEqual(describeLines(new Map([['src/b.ts', [7, 1, 2, 3]], ['src/a.ts', [5]]])), ['src/a.ts:5', 'src/b.ts:1-3, 7']);
});

test('unmeasuredFiles lists changed sources the report skips, next to files it covers', () => {
  const coverage = parseLcov(LCOV, CWD);
  const sources = new Set(['src/a.ts', 'src/new.ts', 'src/deep/er.ts', 'tools/build.ts', 'eslint.config.js']);
  const changed = ['src/a.ts', 'src/new.ts', 'src/deep/er.ts', 'src/new.ts', 'tools/build.ts', 'eslint.config.js', 'src/notes.md'];
  assert.deepEqual(unmeasuredFiles(changed, coverage, sources), ['src/deep/er.ts', 'src/new.ts']);
  assert.deepEqual(unmeasuredFiles(changed, new Map(), sources), [], 'an empty report gives no neighbours to compare with');
});

test('untestedFiles lists new sources the report covers with no line hit', () => {
  const lcov = [
    'SF:src/idle.ts\nDA:1,0\nDA:2,0\nLF:2\nLH:0\nend_of_record',
    'SF:src/used.ts\nDA:1,3\nLF:1\nLH:1\nend_of_record',
    'SF:src/types.ts\nLF:0\nLH:0\nend_of_record',
    'SF:src/idle.test.ts\nDA:1,0\nLF:1\nLH:0\nend_of_record',
  ].join('\n');
  const coverage = parseLcov(lcov, CWD);
  const sources = new Set(['src/idle.ts', 'src/used.ts', 'src/types.ts', 'src/absent.ts']);
  const created = ['src/used.ts', 'src/idle.ts', 'src/idle.ts', 'src/types.ts', 'src/absent.ts', 'src/idle.test.ts'];
  assert.deepEqual(untestedFiles(created, coverage, sources), ['src/idle.ts']);
});
