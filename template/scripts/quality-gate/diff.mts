/** The change under review: the working tree against the merge base with the base branch. */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { git, gitList } from './util.mts';

export type ChangedFile = {
  /** From the root of the repository, which in a monorepo is above the folder being measured. */
  path: string;
  /** Where the file was at the merge base; null when the change creates it. */
  from: string | null;
  deleted: boolean;
};

export type Change = {
  /** The commit the change is compared with. */
  mergeBase: string;
  root: string;
  /** Folder where the gate runs, from the root: "" or "packages/api/". */
  prefix: string;
  files: ChangedFile[];
  /** Added lines per code file, keyed by path from the folder where the gate runs. */
  added: Map<string, number[]>;
};

/** What the added lines are read from; images and the like are left out. */
const CODE = ['js', 'jsx', 'cjs', 'mjs', 'ts', 'tsx', 'cts', 'mts', 'vue', 'svelte', 'astro', 'snap'].map((extension) => `*.${extension}`);

/** Null when `baseRef` is unknown or shares no history with HEAD. */
export function readChange(baseRef: string, cwd: string): Change | null {
  const mergeBase = git(['merge-base', baseRef, 'HEAD'], cwd)?.trim();
  if (!mergeBase) return null;
  const root = resolve(cwd, git(['rev-parse', '--show-cdup'], cwd)?.trim() ?? '');
  const prefix = git(['rev-parse', '--show-prefix'], cwd)?.trim() ?? '';
  const files = parseNameStatus(gitList(['diff', '--name-status', '-M', '-z', mergeBase], cwd) ?? []);
  // --text: a .gitattributes that calls the sources binary would otherwise leave the diff empty.
  const diff = ['diff', '-U0', '-M', '--text', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '--relative', '--diff-filter=AMR', mergeBase];
  const patch = git([...diff, '--', ...CODE], cwd);
  if (patch === null) throw new Error(`git could not compare the working tree with ${mergeBase}`);
  const added = parseAddedLines(patch);
  const change: Change = { mergeBase, root, prefix, files, added };
  // Files git does not track yet (local runs before a commit) are entirely new.
  for (const path of gitList(['ls-files', '--others', '--exclude-standard', '--full-name', '-z', ':/'], cwd) ?? []) {
    files.push({ path, from: null, deleted: false });
    const file = localPath(change, path);
    if (file !== null) added.set(file, Array.from({ length: (textAfter(change, path) ?? '').split('\n').length }, (_, index) => index + 1));
  }
  return change;
}

/** `git diff --name-status -z`: a status, then one path, or two for a rename. */
export function parseNameStatus(entries: string[]): ChangedFile[] {
  const files: ChangedFile[] = [];
  for (let index = 0; index < entries.length; ) {
    const status = entries[index++] ?? '';
    const from = entries[index++] ?? '';
    const path = /^[RC]/.test(status) ? (entries[index++] ?? '') : from;
    files.push({ path, from: /^[AC]/.test(status) ? null : from, deleted: status === 'D' });
  }
  return files;
}

/**
 * Added line numbers per file, from a `-U0` unified diff. The body of each hunk is skipped by
 * the length its header states, so a changed line that looks like a header is not read as one.
 */
export function parseAddedLines(diff: string): Map<string, number[]> {
  const added = new Map<string, number[]>();
  let file: string | null = null;
  let body = 0;
  for (const line of diff.split('\n')) {
    if (body > 0) {
      if (!line.startsWith('\\')) body--;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).trimEnd();
      file = target === '/dev/null' ? null : target.replace(/^b\//, '');
      continue;
    }
    const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (!file || !hunk) continue;
    const count = Number(hunk[3] ?? 1);
    body = Number(hunk[1] ?? 1) + count;
    const lines = added.get(file) ?? [];
    for (let offset = 0; offset < count; offset++) lines.push(Number(hunk[2]) + offset);
    added.set(file, lines);
  }
  return added;
}

/** The path from the folder where the gate runs, or null for a file outside it. */
export function localPath({ prefix }: Change, path: string): string | null {
  return path.startsWith(prefix) ? path.slice(prefix.length) : null;
}

/** The files the change touches, under their old and new names, from the folder where the gate runs. */
export function touchedFiles(change: Change | null): Set<string> {
  const names = change?.files.flatMap(({ path, from }) => [localPath(change, path), localPath(change, from ?? path)]) ?? [];
  return new Set(names.filter((name): name is string => name !== null));
}

export function textBefore({ mergeBase, root }: Change, path: string | null): string | null {
  return path === null ? null : git(['show', `${mergeBase}:${path}`], root);
}

export function textAfter({ root }: Change, path: string): string | null {
  const file = resolve(root, path);
  return existsSync(file) && statSync(file).isFile() ? readFileSync(file, 'utf8') : null;
}
