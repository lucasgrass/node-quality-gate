import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_CONFIG, resolveConfig } from '../template/scripts/quality-gate/config.mts';
import type { Change, ChangedFile } from '../template/scripts/quality-gate/diff.mts';
import { align, compare, excess, freshCopies, parseBaseline, toBaseline, type Where } from '../template/scripts/quality-gate/ratchet.mts';
import type { Baseline, Metrics } from '../template/scripts/quality-gate/types.mts';
import { BASELINE, CURRENT, LLM } from './fixtures.mts';

const NOWHERE: Where = { violations: {}, copies: [] };

function change(files: Array<Partial<ChangedFile> & { path: string }>, prefix = ''): Change {
  const complete = files.map((file) => ({ from: file.path, deleted: false, ...file }));
  return { mergeBase: 'abc', root: '/repo', prefix, files: complete, added: new Map(files.map(({ path }) => [path.slice(prefix.length), [1, 2, 3]])) };
}

const texts = (before: Metrics, after: Metrics, where = NOWHERE, config = DEFAULT_CONFIG): string[] =>
  compare(before, after, { config, where }).findings.map(({ mode, text, fix }) => `${mode}: ${text}. ${fix}`);

test('compare says what got worse, where, and what a fix achieves', () => {
  const where: Where = { violations: { [LLM]: { complexity: [12, 40, 41, 42] } }, copies: [] };
  assert.deepEqual(texts(BASELINE, CURRENT, where), [
    `block: complexity (limit 20) violations went from 2 to 9: ${LLM}:12, 40-42 (2 -> 9). Split the function or remove branches until every piece is within the limit`,
    `block: ${LLM} grew from 1008 to 1140 lines and from 36385 to 42083 bytes while already over the limit. Move a responsibility to a file of its own`,
  ]);
  assert.deepEqual(compare(BASELINE, CURRENT, { config: DEFAULT_CONFIG, where }).improvements, [
    'Lines coverage improved from 7.16% to 10.42%',
    'max-params violations decreased from 4 to 1',
    'Oversized files decreased from 3 to 2',
    'Duplicated fragments decreased from 95 to 90',
  ]);
});

test('coverage is worse only when the percentage drops and more lines are uncovered', () => {
  const at = (lines: number, uncovered: number | null): Metrics => ({ ...BASELINE, coverage: { lines, uncovered } });
  assert.deepEqual(texts(at(80, 200), at(75, 200)), [], 'covered code was deleted; nothing is left untested');
  assert.deepEqual(texts(at(80, 200), at(79.95, 210)), [], 'inside the tolerance');
  assert.deepEqual(texts(at(80, 200), at(85, 300)), [], 'more code, most of it tested');
  assert.match(texts(at(80, 200), at(75, 260))[0] ?? '', /^block: Lines coverage dropped from 80% to 75%, and lines no test runs went from 200 to 260\. /);
  assert.match(texts(at(80, null), at(75, 200))[0] ?? '', /^block: Lines coverage dropped from 80% to 75%\. /, 'a 0.2 baseline has only the percentage');
});

test('a rule counts per file for files the baseline knows and in total for new ones', () => {
  const rules = (ruleViolations: Metrics['ruleViolations']): Metrics => ({ ...BASELINE, ruleViolations });
  const before = rules({ 'src/a.ts': { complexity: 2 }, 'src/b.ts': { complexity: 1 } });
  assert.deepEqual(texts(before, rules({ 'src/a.ts': { complexity: 1 }, 'src/new.ts': { complexity: 2 } })), [], 'moved to a new file');
  assert.match(texts(before, rules({ 'src/a.ts': { complexity: 3 } }))[0] ?? '', /^block: complexity \(limit 20\) violations grew in one file while the total went from 3 to 3: src\/a\.ts/);
  assert.match(texts(before, rules({ 'src/a.ts': { complexity: 2 }, 'src/new.ts': { complexity: 2 } }))[0] ?? '', /went from 3 to 4: src\/new\.ts/);
  assert.deepEqual(texts(rules({}), rules({ 'src/a.ts': { 'max-depth': 3 } })), [], 'a rule the config does not have');
});

test('each check has its own mode', () => {
  const worse: Metrics = {
    ...BASELINE,
    duplicatedFragments: 97,
    oversized: { ...BASELINE.oversized, 'src/new.js': { lines: 500, bytes: 1000 } },
    ruleViolations: { [LLM]: { complexity: 3, 'max-params': 5 } },
  };
  const copies = [{ file: 'src/x.ts', startLine: 8, endLine: 35, copyOf: { file: 'src/legacy.ts', startLine: 1, endLine: 28 } }];
  const modes = (config = DEFAULT_CONFIG): string[] => texts(BASELINE, worse, { violations: {}, copies }, config).map((text) => text.slice(0, 22));
  assert.deepEqual(modes(), ['block: complexity (lim', 'warn: max-params (limi', 'block: src/new.js has ', 'warn: Duplicated fragm']);
  const flipped = resolveConfig({ eslint: { warnOnly: ['complexity'] }, size: { mode: 'warn' }, duplication: { mode: 'block' } });
  assert.deepEqual(modes(flipped), ['warn: complexity (limi', 'block: max-params (lim', 'warn: src/new.js has 5', 'block: Duplicated frag']);
  assert.match(texts(BASELINE, worse, { violations: {}, copies }).at(-1) ?? '', /went from 95 to 97: src\/x\.ts:8-35 repeats src\/legacy\.ts:1-28\./);
  assert.equal(texts(BASELINE, worse).length, 3, 'copies nobody added in this change are not its problem');
});

test('freshCopies keeps the blocks on added lines and names each pair once', () => {
  const a = { file: 'src/a.ts', startLine: 2, endLine: 13 };
  const b = { file: 'src/b.ts', startLine: 2, endLine: 24 };
  const blocks = [{ ...a, copyOf: b }, { ...b, copyOf: a }];
  assert.deepEqual(freshCopies(blocks, change([{ path: 'src/b.ts' }])), [blocks[1]]);
  assert.deepEqual(freshCopies(blocks, change([{ path: 'src/a.ts' }, { path: 'src/b.ts' }])), [blocks[0]]);
  assert.deepEqual(freshCopies(blocks, change([{ path: 'src/c.ts' }])), []);
  assert.deepEqual(freshCopies(blocks, null), [blocks[0]]);
});

test('align compares only the files the change touches, under their new name', () => {
  const baseline: Baseline = { ...BASELINE, schemaVersion: 2, tool: 't', ruleViolations: { 'src/a.ts': { complexity: 1 }, 'src/b.ts': { complexity: 1 } } };
  const current: Metrics = { ...BASELINE, ruleViolations: { 'src/a2.ts': { complexity: 2 }, 'src/b.ts': { complexity: 5 }, 'src/c.ts': { complexity: 9 } } };
  const renamed = change([{ path: 'src/a2.ts', from: 'src/a.ts' }]);
  assert.deepEqual(align(baseline, current, renamed).ruleViolations, { 'src/a2.ts': { complexity: 1 }, 'src/b.ts': { complexity: 5 }, 'src/c.ts': { complexity: 9 } });
  const inPackage = change([{ path: 'packages/api/src/a2.ts', from: 'packages/api/src/a.ts' }], 'packages/api/');
  assert.deepEqual(align(baseline, current, inPackage).ruleViolations['src/a2.ts'], { complexity: 1 });
  assert.deepEqual(align(baseline, current, change([])).ruleViolations, baseline.ruleViolations, 'on the base branch itself nothing is forgiven');
  assert.deepEqual(align({ ...baseline, schemaVersion: 1 }, current, change([])).ruleViolations, current.ruleViolations, 'the old format counted differently');
});

test('excess names what a baseline allows beyond the base branch and the code', () => {
  const limits = { tolerance: 0.1, slack: 2 };
  assert.deepEqual(excess(BASELINE, { base: BASELINE, measured: CURRENT }, limits), [], 'not updated after an improvement');
  assert.deepEqual(excess(CURRENT, { base: BASELINE, measured: CURRENT }, limits), [], 'written by the baseline command');
  const padded: Metrics = {
    coverage: { lines: 5, uncovered: 1000 },
    duplicatedFragments: 99,
    oversized: { 'src/a.ts': { lines: 900, bytes: 10 } },
    ruleViolations: { [LLM]: { complexity: 10 } },
  };
  assert.deepEqual(excess(padded, { base: BASELINE, measured: CURRENT }, limits), [
    'lines coverage: 5%, where the code has 10.42%',
    'uncovered lines: 1000, where 900 is enough',
    'duplicated fragments: 99, where 95 is enough',
    'lines in src/a.ts: 900, where 0 is enough',
    'bytes in src/a.ts: 10, where 0 is enough',
    `complexity violations in ${LLM}: 10, where 9 is enough`,
  ]);
  const drifting = (lines: number, uncovered: number): string[] =>
    excess({ ...BASELINE, coverage: { lines, uncovered } }, { base: { ...BASELINE, coverage: { lines: 79.9, uncovered: 202 } }, measured: { ...BASELINE, coverage: { lines: 80, uncovered: 200 } } }, limits);
  assert.deepEqual(drifting(79.9, 202), []);
  assert.equal(drifting(79.8, 204).length, 2, 'the allowance does not add up from one change to the next');
});

test('a baseline round-trips, and coverage within the tolerance keeps the earlier value', () => {
  const baseline = toBaseline(CURRENT, 'node-quality-gate 0.3.0');
  assert.deepEqual(Object.keys(baseline), ['schemaVersion', 'tool', 'coverage', 'duplicatedFragments', 'oversized', 'ruleViolations'], 'nothing that changes on every run');
  assert.deepEqual(parseBaseline(JSON.stringify(baseline), 'baseline'), baseline);
  const held = (lines: number): number => toBaseline({ ...CURRENT, coverage: { lines, uncovered: 1 } }, 't', { previous: CURRENT, tolerance: 0.1 }).coverage.lines;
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
