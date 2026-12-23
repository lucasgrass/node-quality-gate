/** A throwaway git repository to run the gate in, with the ESLint this repository installs. */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const CLI = resolve(import.meta.dirname, '../template/scripts/quality-gate/cli.mts');
const ESLINT = resolve(import.meta.dirname, '../node_modules/eslint/bin/eslint.js');

export type Result = { status: number | null; output: string };
export type Repo = {
  dir: string;
  git: (...args: string[]) => string;
  write: (file: string, content: string | object) => void;
  read: (file: string) => string;
  remove: (file: string) => void;
  commit: (message: string) => void;
  /** A clean checkout of a new branch that starts at main. */
  branch: (name: string) => void;
  /** Runs a command of the gate with `--base main`. */
  gate: (...args: string[]) => Result;
  /** The same, from a folder inside the repository. */
  gateIn: (folder: string, ...args: string[]) => Result;
  report: () => Record<string, unknown>;
  dispose: () => void;
};

export function createRepo(): Repo {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'qg-repo-')));
  // Inside a git hook these point at the repository being committed to, which is not this one.
  const env: NodeJS.ProcessEnv = { ...process.env, QG_ESLINT_COMMAND: `${process.execPath} ${ESLINT}` };
  for (const name of Object.keys(env)) if (/^(GIT|GITHUB|QG_INCLUDE)_/.test(name)) delete env[name];

  const git = (...args: string[]): string => {
    const identity = ['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false'];
    const result = spawnSync('git', [...identity, ...args], { cwd: dir, encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  git('init', '--quiet', '--initial-branch=main');
  assert.equal(git('rev-parse', '--show-toplevel').trim(), dir);

  const path = (file: string): string => join(dir, file);
  const gateIn = (folder: string, ...args: string[]): Result => {
    const result = spawnSync(process.execPath, [CLI, '--base', 'main', ...args], { cwd: path(folder), encoding: 'utf8', env });
    return { status: result.status, output: `${result.stdout}${result.stderr}` };
  };
  return {
    dir,
    git,
    write: (file, content) => {
      mkdirSync(dirname(path(file)), { recursive: true });
      writeFileSync(path(file), typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`);
    },
    read: (file) => readFileSync(path(file), 'utf8'),
    remove: (file) => rmSync(path(file), { recursive: true }),
    commit: (message) => {
      git('add', '--all');
      git('commit', '--quiet', '--message', message);
    },
    branch: (name) => {
      assert.equal(git('rev-parse', '--show-toplevel').trim(), dir); // what follows discards changes
      git('switch', '--quiet', '--discard-changes', '--force-create', name, 'main');
      git('clean', '--quiet', '--force', '-d');
    },
    gate: (...args) => gateIn('.', ...args),
    gateIn,
    report: () => JSON.parse(readFileSync(path('reports/quality-gate.json'), 'utf8')) as Record<string, unknown>,
    dispose: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** lcov for files of `lines` lines each, of which the first `hit` run. */
export function lcov(files: Record<string, { lines: number; hit: number }>): string {
  return Object.entries(files)
    .map(([file, { lines, hit }]) => {
      const records = Array.from({ length: lines }, (_, index) => `DA:${index + 1},${index < hit ? 1 : 0}`);
      return `SF:${file}\n${records.join('\n')}\nLF:${lines}\nLH:${hit}\nend_of_record\n`;
    })
    .join('');
}
