import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseBaseline, reviewBaseline, toBaseline, type Review, type ReviewInputs } from '../template/scripts/quality-gate/baseline.mts';
import { DEFAULT_CONFIG, resolveConfig } from '../template/scripts/quality-gate/config.mts';
import type { Change } from '../template/scripts/quality-gate/diff.mts';
import type { Metrics } from '../template/scripts/quality-gate/types.mts';
import { BASELINE, CURRENT, LLM } from './fixtures.mts';

function review(committed: Metrics, base: Metrics, measured: Metrics, more: Partial<ReviewInputs> = {}): Review {
  const [mine, theirs] = [toBaseline(committed, 't'), toBaseline(base, 't')];
  return reviewBaseline(mine, { base: theirs, change: null, measured, config: DEFAULT_CONFIG, answersFor: () => true, slack: 2, ...more });
}
const CLEAN: Review = { missing: [], behind: [], excess: [], unlocked: false };

test('the baseline the command writes is always accepted, and so is one left as it was after an improvement', () => {
  assert.deepEqual(review(CURRENT, BASELINE, CURRENT), CLEAN);
  assert.deepEqual(review(BASELINE, BASELINE, BASELINE), CLEAN);
  assert.deepEqual(review(CURRENT, CURRENT, BASELINE).missing.map(({ key }) => key), ['coverage', 'size of src/old.js', 'size of src/old.js'], 'max-params only warns');
  const better: Metrics = { ...BASELINE, coverage: { lines: 9, uncovered: 880 }, ruleViolations: {} };
  assert.deepEqual(review(BASELINE, BASELINE, better), { ...CLEAN, unlocked: true });
});

test('a file renamed, recorded and then improved is not excess', () => {
  const long = (file: string, lines: number): Metrics => ({ ...BASELINE, oversized: { [file]: { lines, bytes: 1 } } });
  const change: Change = { mergeBase: 'abc', root: '/repo', prefix: '', files: [{ path: 'b.ts', from: 'a.ts', deleted: false }], added: new Map(), before: new Map() };
  assert.deepEqual(review(long('b.ts', 500), long('a.ts', 500), long('b.ts', 450), { change }), { ...CLEAN, unlocked: true });
  assert.deepEqual(review(long('a.ts', 500), long('a.ts', 500), long('b.ts', 500), { change }).excess, [], 'the old name still there');
});

test('every number recorded worse than on the base branch and in the code is excess', () => {
  const padded: Metrics = {
    coverage: { lines: 5, uncovered: 1000 },
    duplicatedFragments: 99,
    oversized: { 'src/a.ts': { lines: 900, bytes: 10 } },
    ruleViolations: { [LLM]: { complexity: 10 } },
  };
  assert.deepEqual(review(padded, BASELINE, CURRENT).excess, [
    'lines coverage: 5% recorded, 7.16% on the base branch and 10.42% in the code',
    'uncovered lines: 1000 recorded, 900 on the base branch and 870 in the code',
    'duplicated fragments: 99 recorded, 95 on the base branch and 90 in the code',
    'lines in `src/a.ts`: 900 recorded, 0 on the base branch and 0 in the code',
    'bytes in `src/a.ts`: 10 recorded, 0 on the base branch and 0 in the code',
    `complexity violations in \`${LLM}\`: 10 recorded, 2 on the base branch and 9 in the code`,
  ]);
});

test('a record kept in the old place and repeated in the new one is excess in the total', () => {
  const at = (...files: string[]): Metrics => ({
    ...BASELINE,
    oversized: Object.fromEntries(files.map((file) => [file, { lines: 500, bytes: 9 }])),
    ruleViolations: Object.fromEntries(files.map((file) => [file, { complexity: 1 }])),
  });
  assert.deepEqual(review(at('a.ts', 'b.ts'), at('a.ts'), at('b.ts')).excess, [
    'oversized files in total: 2 recorded, 1 on the base branch and 1 in the code',
    'complexity violations in total: 2 recorded, 1 on the base branch and 1 in the code',
  ]);
  assert.deepEqual(review(at('b.ts'), at('a.ts'), at('b.ts')), CLEAN);
  assert.deepEqual(review(at('a.ts', 'b.ts'), at('a.ts'), at('a.ts', 'b.ts')).excess, [], 'a real increase is judged as a regression');
});

test('coverage: noise between machines is accepted, and a drop inside the tolerance is not written down', () => {
  const at = (lines: number, uncovered = 200): Metrics => ({ ...BASELINE, coverage: { lines, uncovered } });
  assert.deepEqual(review(at(80), at(80), at(79.9, 202)), CLEAN, 'not updated');
  assert.deepEqual(review(at(85), at(80), at(84.9)), CLEAN, 'recorded on another machine');
  assert.deepEqual(review(at(59.9, 402), at(80), at(60, 400)), CLEAN, 'a drop recorded on another machine');
  assert.equal(review(at(79.9), at(80), at(79.9)).excess.length, 1, 'a little at a time adds up');
  assert.equal(review(at(59.8), at(80), at(60)).excess.length, 1);
  assert.deepEqual(review(at(79.88), at(80), at(79.92, 196)), CLEAN, 'covered code deleted, just past the tolerance on one machine and inside on the other');
  assert.equal(review(at(79.88, 205), at(80), at(79.92, 204)).excess.length, 1, 'the same numbers with more code untested');
  assert.equal(review(at(80, 203), at(80), at(80)).excess.length, 1);
  assert.deepEqual(review(at(80), at(80), at(60)).missing, [{ key: 'coverage', text: 'lines coverage: 80% recorded, 60% in the code' }]);
  assert.deepEqual(review(at(80, 10), at(80), at(80)).missing.map(({ text }) => text), ['uncovered lines: 10 recorded, 200 on the base branch and 200 in the code']);
  assert.deepEqual(review(at(80), at(80), at(85, 300)), { ...CLEAN, unlocked: true }, 'more code, most of it tested');
});

test('what is missing blocks for the files the change answers for, and only where the check itself blocks', () => {
  const none: Metrics = { ...BASELINE, duplicatedFragments: 0, oversized: {}, ruleViolations: {} };
  const code: Metrics = {
    ...none,
    duplicatedFragments: 2,
    oversized: { 'src/b.ts': { lines: 500, bytes: 9 } },
    ruleViolations: { 'src/a.ts': { complexity: 1, 'max-params': 1 }, 'src/lost.ts': { complexity: 1 } },
  };
  const base: Metrics = { ...none, ruleViolations: { 'src/lost.ts': { complexity: 1 } } };
  const answersFor = (file: string | null): boolean => file === null || file === 'src/a.ts';
  const { missing, behind } = review(none, base, code, { answersFor });
  assert.deepEqual(missing.map(({ text }) => text), [
    'complexity violations in `src/a.ts`: 0 recorded, 1 in the code',
    'complexity violations in `src/lost.ts`: 0 recorded, 1 in the code', // the change does not touch it, and removed its record
  ]);
  assert.deepEqual(behind, ['lines in `src/b.ts`: 0 recorded, 500 in the code', 'bytes in `src/b.ts`: 0 recorded, 9 in the code']);
  const flipped = resolveConfig({ eslint: { warnOnly: ['complexity'] }, size: { mode: 'warn' }, duplication: { mode: 'block' } });
  const other = review(none, base, code, { answersFor, config: flipped });
  assert.deepEqual(other.missing, [
    { key: 'duplication', text: 'duplicated fragments: 0 recorded, 2 in the code' },
    { key: 'max-params', text: 'max-params violations in `src/a.ts`: 0 recorded, 1 in the code' },
  ]);
  assert.deepEqual(other.behind, []);
});

test('a baseline round-trips, and coverage within the tolerance keeps the earlier value', () => {
  const baseline = toBaseline(CURRENT, 'node-quality-gate 0.3.0');
  assert.deepEqual(Object.keys(baseline), ['schemaVersion', 'tool', 'coverage', 'duplicatedFragments', 'oversized', 'ruleViolations'], 'nothing that changes on every run');
  assert.deepEqual(parseBaseline(JSON.stringify(baseline), 'baseline'), baseline);
  const held = (lines: number): number => toBaseline({ ...CURRENT, coverage: { lines, uncovered: 1 } }, 't', CURRENT, 0.1).coverage.lines;
  assert.equal(held(10.35), 10.42);
  assert.equal(held(10.2), 10.2);
  assert.equal(held(11), 11);
});

test('parseBaseline reads the 0.2 format and refuses what it does not know', () => {
  const old = {
    schemaVersion: 1,
    tool: 'node-quality-gate 0.2.0',
    coverage: { lines: 80, functions: 70, branches: 60 },
    duplication: { percentage: 2.2, fragments: 95 },
    violations: { qualityRules: 1, oversizedFiles: 0 },
    oversized: {},
    ruleViolations: { 'src/a.ts': { 'max-depth': 1 } },
  };
  assert.deepEqual(parseBaseline(JSON.stringify(old), 'baseline'), {
    schemaVersion: 1,
    tool: 'node-quality-gate 0.2.0',
    coverage: { lines: 80, uncovered: null },
    duplicatedFragments: 95,
    oversized: {},
    ruleViolations: { 'src/a.ts': { 'max-depth': 1 } },
  });
  const read = (value: unknown) => () => parseBaseline(typeof value === 'string' ? value : JSON.stringify(value), 'baseline');
  assert.throws(read({ ...old, schemaVersion: 3 }), /schemaVersion 3; this gate reads up to 2/);
  assert.throws(read({ ...old, schemaVersion: 2 }), /coverage\.uncovered is not a number/);
  assert.throws(read({ ...old, coverage: { lines: 'x' } }), /coverage\.lines is not a number/);
  assert.throws(read('<<<<<<< HEAD'), /baseline is not a JSON object/);
});
