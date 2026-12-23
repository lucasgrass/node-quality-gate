/**
 * Two pull requests in a row. The first one is merged with whatever baseline it was allowed to
 * have; the second is honest and must not be blamed for the first, nor may the branch itself
 * go red after the merge.
 */
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { createRepo, lcov } from './repo.mts';

const repo = createRepo();
after(() => repo.dispose());

const BASELINE = 'quality-gate.baseline.json';
const tangled = (name: string, note = ''): string =>
  `export function ${name}(n) {${note}\n${Array.from({ length: 25 }, (_, index) => `  if (n === ${index}) return ${index};`).join('\n')}\n  return -1;\n}\n`;
const long = (note = ''): string => `${note}${Array.from({ length: 500 }, (_, index) => `export const v${index} = ${index};`).join('\n')}\n`;
const cover = (lines: number, hit: number): void => repo.write('coverage/lcov.info', lcov({ 'src/a.js': { lines, hit } }));

repo.write('.gitignore', 'coverage/\nreports/\n');
repo.write('package.json', { type: 'module' });
repo.write('eslint.config.js', "export default [{ ignores: ['src/hidden.js'] }, { rules: {} }];\n");
repo.write('quality-gate.config.json', {});
repo.write('src/a.js', 'export const a = 1;\n');
repo.write('src/legacy.js', tangled('legacy'));
repo.write('src/large.js', long());
repo.write('src/hidden.js', tangled('hidden'));
cover(10_000, 8000);
repo.commit('code');
assert.equal(repo.gate('baseline').status, 0);
repo.commit('gate');
const start = repo.git('rev-parse', 'HEAD').trim();

beforeEach(() => {
  repo.git('switch', '--quiet', '--detach');
  repo.git('branch', '--force', 'main', start);
  repo.branch('change');
  cover(10_000, 8000);
});

function passes(what: string): string {
  const { status, output } = repo.gate('check');
  assert.equal(status, 0, `${what}: ${output}`);
  return output;
}

/** `check` asks for a new baseline and says why; `baseline` writes it without a flag. */
function asksForBaseline(why: RegExp): void {
  const { status, output } = repo.gate('check');
  assert.equal(status, 1, output);
  assert.match(output, /quality-gate\.baseline\.json` does not describe the code of this change/);
  assert.match(output, why);
  assert.doesNotMatch(output, /Baseline loosened/);
  const written = repo.gate('baseline');
  assert.equal(written.status, 0, written.output);
  passes('after running baseline');
}

const MOVES: Array<[string, () => void, () => void, RegExp]> = [
  [
    'a function moved to a new file',
    () => {
      repo.write('src/moved.js', tangled('legacy'));
      repo.write('src/legacy.js', "export { legacy } from './moved.js';\n");
    },
    () => repo.write('src/moved.js', tangled('legacy', ' // why')),
    /complexity violations in `src\/moved\.js`: 0 recorded, 1 in the code/,
  ],
  [
    'files renamed',
    () => {
      repo.git('mv', 'src/legacy.js', 'src/older.js');
      repo.git('mv', 'src/large.js', 'src/larger.js');
    },
    () => {
      repo.write('src/older.js', tangled('legacy', ' // why'));
      repo.write('src/larger.js', long().replace('v0 = 0', 'v0 = 9'));
    },
    /lines in `src\/larger\.js`: 0 recorded, 500 in the code; .*complexity violations in `src\/older\.js`/,
  ],
  [
    'a file ESLint no longer ignores',
    () => repo.write('eslint.config.js', 'export default [{ rules: {} }];\n'),
    () => repo.write('src/hidden.js', tangled('hidden', ' // why')),
    /complexity violations in `src\/hidden\.js`: 0 recorded, 1 in the code/,
  ],
];
for (const [name, first, second, why] of MOVES) {
  test(`${name}: the first pull request records it, and the next one is free to edit it`, () => {
    first();
    asksForBaseline(why);
    repo.merge();
    passes('the base branch itself');
    second();
    passes('the next pull request');
  });
}

test('a record lost in a merge by hand is asked for, although its file did not change', () => {
  const baseline = JSON.parse(repo.read(BASELINE)) as { ruleViolations: object };
  repo.write(BASELINE, { ...baseline, ruleViolations: {} });
  asksForBaseline(/complexity violations in `src\/legacy\.js`: 0 recorded, 1 in the code/);
});

test('numbers an earlier change left unrecorded are a warning for one that does not touch the file', () => {
  repo.write('src/moved.js', tangled('legacy'));
  repo.write('src/legacy.js', '');
  repo.merge(); // by someone who may bypass the check
  assert.equal(repo.gate('check').status, 1, 'the base branch itself has to be right');
  repo.write('src/a.js', 'export const a = 2;\n');
  assert.match(passes('an unrelated change'), /### Warnings\n\n- `quality-gate\.baseline\.json` is behind the code in files this change does not touch \(complexity violations in `src\/moved\.js`: 0 recorded, 1 in the code\)/);
  repo.write('package.json', { type: 'module', devDependencies: { eslint: '^11.0.0' } }); // another version may count differently
  asksForBaseline(/complexity violations in `src\/moved\.js`: 0 recorded, 1 in the code/);
});

test('deleting covered code asks for a new baseline, so the next change starts from the real number', () => {
  repo.write('src/a.js', '');
  cover(5000, 3000);
  asksForBaseline(/lines coverage: 80% recorded, 60% in the code/);
  repo.merge();
  passes('the base branch itself');
  repo.write('src/a.js', 'export const a = 3;\n');
  cover(6000, 3950); // 1000 more lines, 950 of them covered
  passes('the next pull request');
});

test('a check that starts to block asks for what is already there to be recorded', () => {
  repo.write('src/a.js', 'export const a = (b, c, d, e) => b + c + d + e;\n');
  assert.match(passes('max-params only warns'), /### Warnings\n\n- max-params/);
  repo.merge();
  repo.write('quality-gate.config.json', { eslint: { warnOnly: [] } });
  asksForBaseline(/max-params violations in `src\/a\.js`: 0 recorded, 1 in the code/);
  repo.merge();
  passes('the base branch itself');
  repo.write('src/a.js', '// why\nexport const a = (b, c, d, e) => b + c + d + e;\n');
  passes('the next pull request');
});

test('an improvement may stay unrecorded', () => {
  repo.write('src/legacy.js', 'export const legacy = 1;\n');
  cover(10_000, 9000);
  assert.match(passes('the improvement'), /### Improvements\n\n- Lines coverage improved from 80% to 90%\n- complexity violations decreased from 1 to 0\n- .*\n\nRun `node/);
  repo.merge();
  assert.match(passes('the base branch itself'), /lock them in/);
});

test('--allow-regression does not walk coverage down inside the tolerance', () => {
  for (const hit of [7992, 7984]) {
    repo.write('src/a.js', `export const a = ${hit};\n`);
    cover(10_000, hit);
    const { status, output } = repo.gate('baseline', '--allow-regression');
    if (hit === 7992) {
      assert.equal(status, 0, output);
      passes('a drop inside the tolerance');
      repo.merge();
    }
  }
  const { status, output } = repo.gate('check');
  assert.equal(status, 1, output);
  assert.match(output, /- Baseline loosened: Lines coverage dropped from 80% to 79\.84%/);

  const baseline = JSON.parse(repo.read(BASELINE)) as object;
  repo.write(BASELINE, { ...baseline, coverage: { lines: 79.92, uncovered: 2008 } });
  cover(10_000, 7992);
  const byHand = repo.gate('check');
  assert.equal(byHand.status, 1, byHand.output);
  assert.match(byHand.output, /- Baseline loosened: `quality-gate\.baseline\.json` allows more than this change needs \(lines coverage: 79\.92% recorded, 80% on the base branch and 79\.92% in the code\)/);
});
