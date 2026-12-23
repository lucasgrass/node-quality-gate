/**
 * End-to-end check of the template against example/:
 * copy → lint → types → coverage → doctor → check (no baseline) → baseline → check (pass)
 * → inject regressions → check (fail, with the expected messages) → baseline refuses → restore.
 *
 *   npm run test:e2e
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const example = resolve(root, 'example');
const template = resolve(root, 'template');
const gate = ['scripts/quality-gate/cli.mts'];
const copies = ['scripts', 'quality-gate.config.json', 'quality-gate.baseline.json', 'reports', 'coverage'];

type Run = { status: number | null; stdout: string; stderr: string };

function run(command: string, args: string[], expect = 0, env: Record<string, string> = {}): Run {
  const result = spawnSync(command, args, {
    cwd: example,
    encoding: 'utf8',
    env: { ...process.env, GITHUB_ACTIONS: '', GITHUB_STEP_SUMMARY: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== expect) {
    console.error(result.stdout, result.stderr);
    throw new Error(`"${command} ${args.join(' ')}" exited with ${result.status}, expected ${expect}`);
  }
  return result;
}

function step(name: string, body: () => void): void {
  body();
  console.log(`ok  ${name}`);
}

const legacyPath = join(example, 'src/legacy.ts');
const legacyOriginal = readFileSync(legacyPath, 'utf8');
const injected = [join(example, 'src/generated.ts'), join(example, 'src/legacy-copy.ts')];

function restore(): void {
  writeFileSync(legacyPath, legacyOriginal);
  for (const file of injected) rmSync(file, { force: true });
  for (const copy of copies) rmSync(join(example, copy), { recursive: true, force: true });
}

try {
  step('copy the template into example/', () => {
    for (const copy of copies) rmSync(join(example, copy), { recursive: true, force: true });
    cpSync(join(template, 'scripts'), join(example, 'scripts'), { recursive: true });
    cpSync(join(template, 'quality-gate.config.json'), join(example, 'quality-gate.config.json'));
  });

  step('install, lint, check types and test with coverage', () => {
    if (!existsSync(join(example, 'node_modules'))) run('npm', ['ci']);
    run('npm', ['run', 'lint']);
    run('npx', ['--no-install', 'tsc', '--noEmit']);
    run('npm', ['run', 'test:coverage']);
    assert.ok(existsSync(join(example, 'coverage/lcov.info')), 'coverage/lcov.info was not written');
  });

  step('doctor passes', () => {
    const { stdout } = run('node', [...gate, 'doctor', '--base', 'HEAD']);
    assert.ok(!stdout.includes('FAIL'), stdout);
  });

  step('check without a baseline passes and says so', () => {
    const { stdout } = run('node', [...gate, 'check', '--base', 'HEAD']);
    assert.match(stdout, /Quality gate ✅ passed/);
    assert.match(stdout, /Judged with the config and baseline of this change, because the base branch has none here/);
    assert.match(stdout, /No quality-gate\.baseline\.json yet/);
  });

  step('baseline records the current state', () => {
    run('node', [...gate, 'baseline', '--base', 'HEAD']);
    const baseline = JSON.parse(readFileSync(join(example, 'quality-gate.baseline.json'), 'utf8'));
    assert.equal(baseline.schemaVersion, 2);
    assert.ok(baseline.coverage.lines > 0 && baseline.coverage.lines < 100, `lines ${baseline.coverage.lines}`);
    assert.ok(baseline.coverage.uncovered > 0);
    assert.deepEqual(baseline.ruleViolations, { 'src/legacy.ts': { 'max-params': 1 } });
    assert.deepEqual(baseline.oversized, {});
    assert.equal(baseline.duplicatedFragments, 0);
  });

  step('check against the fresh baseline passes', () => {
    const { stdout } = run('node', [...gate, 'check', '--base', 'HEAD']);
    assert.match(stdout, /Quality gate ✅ passed/);
    assert.match(stdout, /\| `max-params` violations \| 1 \| 1 \| — \|/);
  });

  step('inject regressions: an oversized file, a tangled function, a copied module', () => {
    const rows = Array.from({ length: 450 }, (_, i) => `export const row${i} = ${i};`).join('\n');
    writeFileSync(injected[0] as string, `${rows}\n`);
    writeFileSync(injected[1] as string, legacyOriginal); // a verbatim copy in a second module
    const branches = Array.from({ length: 25 }, (_, i) => `  if (code === ${i}) return 'state ${i}'; // eslint-disable-line`).join('\n');
    writeFileSync(legacyPath, `${legacyOriginal}\nexport function tangled(code: number): string {\n${branches}\n  return 'unknown';\n}\n`);
    run('npm', ['run', 'test:coverage']);
  });

  step('check fails with the expected regressions and GitHub output', () => {
    const summary = join(mkdtempSync(join(tmpdir(), 'qg-')), 'summary.md');
    const { stdout } = run('node', [...gate, 'check', '--base', 'HEAD'], 1, {
      GITHUB_ACTIONS: 'true',
      GITHUB_STEP_SUMMARY: summary,
    });
    assert.match(stdout, /Quality gate ❌ \d+ regressions/);
    assert.match(stdout, /- `src\/generated\.ts` has 450 lines and \d+ bytes, over the limit of 400 lines or 40000 bytes/);
    assert.match(stdout, /- complexity \(limit 20\) violations went from 0 to 1: `src\/legacy\.ts:\d+` \(0 -> 1\)/);
    assert.match(stdout, /- Lines coverage dropped from [\d.]+% to [\d.]+%, and lines no test runs went from \d+ to \d+/);
    assert.match(stdout, /- Duplicated fragments went from 0 to 2: `src\/legacy-copy\.ts:\d+-\d+` repeats `src\/legacy\.ts:\d+-\d+`/);
    assert.match(stdout, /- Patch coverage [\d.]+% is below the minimum of 80% .* No test runs .*`src\/legacy\.ts:\d+/);
    assert.match(stdout, /^::error title=Quality gate::`src\/generated\.ts` has 450 lines/m);
    assert.match(stdout, /^::warning title=Quality gate::Patch coverage/m);
    assert.match(readFileSync(summary, 'utf8'), /## Quality gate ❌/);
    const report = JSON.parse(readFileSync(join(example, 'reports/quality-gate.json'), 'utf8'));
    assert.equal(report.status, 'fail');
    assert.ok(report.duplicatedBlocks.length >= 2);
  });

  step('baseline refuses to loosen unless asked to', () => {
    const { stderr } = run('node', [...gate, 'baseline', '--base', 'HEAD'], 1);
    assert.match(stderr, /Refusing to loosen quality-gate\.baseline\.json/);
    run('node', [...gate, 'baseline', '--base', 'HEAD', '--allow-regression']);
    const { stdout } = run('node', [...gate, 'check', '--base', 'HEAD']);
    assert.match(stdout, /Quality gate ✅ passed/);
  });

  console.log('\nEnd-to-end run passed.');
} finally {
  restore();
}
