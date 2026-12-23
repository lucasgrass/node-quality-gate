/** ESLint run (quality rules injected as warnings), violation counts, source files, their sizes and exclusion globs. */
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Config } from './config.mts';
import type { FileSize, RuleCounts } from './types.mts';
import { gitList, isRecord, sortRecord, toRepoPath } from './util.mts';

export type LintMessage = { file: string; rule: string; line: number };
export type LintResults = { files: string[]; messages: LintMessage[] };
export type Violations = {
  perFile: Record<string, RuleCounts>;
  /** Lines of each violation, per file and rule. */
  lines: Record<string, Record<string, number[]>>;
};

export const SOURCE = /\.[cm]?[jt]sx?$/;
/** Tools some repositories commit: nobody here wrote them. */
const VENDORED = /(^|\/)(\.yarn\/|\.pnp\.|node_modules\/)/;

/**
 * Arguments appended to the ESLint command: JSON output plus every quality rule at "warn".
 * Comments in the code cannot switch a rule off in this run, and a folder that no longer
 * exists is not an error: the gate itself fails when nothing was linted.
 */
export function eslintArgs(options: Config['eslint'], outputFile: string): string[] {
  const rules = Object.entries(options.qualityRules).flatMap(([rule, option]) => [
    '--rule',
    option === true ? `${rule}: 1` : `${rule}: [1, ${option}]`,
  ]);
  const fixed = ['--format', 'json', '--output-file', outputFile, '--no-warn-ignored', '--no-inline-config', '--no-error-on-unmatched-pattern'];
  return [...options.args, ...fixed, ...rules];
}

/** Runs ESLint with the project's own config and reads the JSON it writes. Exit code 1 (lint errors) is fine. */
export function runEslint(options: Config['eslint'], outputFile: string, cwd: string): LintResults {
  const [command, ...prefix] = options.command.trim().split(/\s+/);
  if (!command) throw new Error('eslint.command is empty');
  mkdirSync(dirname(outputFile), { recursive: true });
  rmSync(outputFile, { force: true }); // never read the result of an earlier run
  const result = spawnSync(command, [...prefix, ...eslintArgs(options, outputFile)], {
    cwd,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error) throw new Error(`could not run "${options.command}": ${result.error.message}`);
  if (result.status !== 0 && result.status !== 1) {
    throw new Error(`ESLint exited with code ${result.status}:\n${result.stderr || result.stdout}`);
  }
  return parseEslintJson(readFileSync(outputFile, 'utf8'), cwd);
}

/** `eslint --format json`: one entry per linted file. One that ESLint could not parse was not linted. */
export function parseEslintJson(text: string, cwd: string): LintResults {
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error('ESLint JSON output is not an array');
  const files: string[] = [];
  const messages: LintMessage[] = [];
  for (const entry of parsed) {
    if (!isRecord(entry) || typeof entry.filePath !== 'string') continue;
    const file = toRepoPath(entry.filePath, cwd);
    const entryMessages: unknown[] = Array.isArray(entry.messages) ? entry.messages : [];
    if (entryMessages.some((message) => isRecord(message) && message.fatal === true)) continue;
    files.push(file);
    for (const message of entryMessages) {
      if (!isRecord(message) || typeof message.ruleId !== 'string') continue;
      messages.push({ file, rule: message.ruleId, line: Number(message.line ?? 1) });
    }
  }
  return { files, messages };
}

export function countViolations(messages: LintMessage[], rules: string[], sources: { has(file: string): boolean }): Violations {
  const lines: Violations['lines'] = {};
  for (const { file, rule, line } of messages) {
    if (rules.includes(rule) && sources.has(file)) ((lines[file] ??= {})[rule] ??= []).push(line);
  }
  const perFile: Record<string, RuleCounts> = {};
  for (const [file, byRule] of Object.entries(lines)) {
    perFile[file] = sortRecord(Object.fromEntries(Object.entries(byRule).map(([rule, found]) => [rule, found.length])));
  }
  return { perFile: sortRecord(perFile), lines };
}

/** Minimal glob support: `**`, `*`, `?`; patterns match repository-relative POSIX paths. */
export function globToRegExp(glob: string): RegExp {
  let source = '';
  for (let i = 0; i < glob.length; i++) {
    const char = glob.charAt(i);
    if (char === '*' && glob.charAt(i + 1) === '*') {
      i++;
      if (glob.charAt(i + 1) === '/') {
        i++;
        source += '(?:.*/)?';
      } else {
        source += '.*';
      }
    } else if (char === '*') {
      source += '[^/]*';
    } else if (char === '?') {
      source += '[^/]';
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${source}$`);
}

export function excluder(patterns: string[]): (file: string) => boolean {
  const expressions = patterns.map(globToRegExp);
  return (file) => expressions.some((expression) => expression.test(file));
}

/**
 * The source files of the repository, from git and not from ESLint, so a file ESLint was told
 * to ignore is still measured. Files of other kinds count when ESLint linted them (`.vue`).
 */
export function readSources(linted: ReadonlySet<string>, excluded: (file: string) => boolean, cwd: string): Map<string, string> {
  const files = gitList(['ls-files', '--cached', '--others', '--exclude-standard', '-z'], cwd);
  if (files === null) throw new Error('not a git repository: the gate reads the list of source files from git');
  const sources = new Map<string, string>();
  for (const file of files) {
    if (!(SOURCE.test(file) || linted.has(file)) || VENDORED.test(file) || excluded(file)) continue;
    const path = resolve(cwd, file);
    if (statSync(path, { throwIfNoEntry: false })?.isFile()) sources.set(file, readFileSync(path, 'utf8'));
  }
  return sources;
}

export function countLines(content: string): number {
  if (content === '') return 0;
  const count = content.split('\n').length;
  return content.endsWith('\n') ? count - 1 : count;
}

/** Files over either limit, with their current size. */
export function oversizedFiles(sources: Map<string, string>, limits: { maxLines: number; maxBytes: number }): Record<string, FileSize> {
  const oversized: Record<string, FileSize> = {};
  for (const [file, content] of sources) {
    const size = { lines: countLines(content), bytes: Buffer.byteLength(content) };
    if (size.lines > limits.maxLines || size.bytes > limits.maxBytes) oversized[file] = size;
  }
  return sortRecord(oversized);
}
