/**
 * Duplicated code, measured the way SonarQube does for JS/TS: lines are normalized (no
 * whitespace, comments, imports or string contents), then every window of `minLines`
 * lines with at least `minTokens` tokens is hashed; a hash seen twice is a clone.
 * Overlapping clone windows merge into one block. Formatting-only changes are ignored,
 * but a copy that was split across more lines is not detected; that is the trade-off
 * for having no parser.
 */
import { createHash } from 'node:crypto';
import type { CodeBlock, DuplicatedBlock } from './types.mts';

export type CodeLine = { line: number; text: string; tokens: number };
export type DuplicationOptions = { minLines: number; minTokens: number };
export const IMPORT_LINE = /^(import[\s{(*L]|export\s+(\*|\{[^}]*\})\s+from\b|(const|let|var)\s[^=]*=\s*require\s*\()/;
export const PUNCTUATION_ONLY = /^[{}()[\];,.:]*$/;
const TOKEN = /\w+|[^\s\w]/g;

type ScanState = { inBlockComment: boolean; inTemplate: boolean };

/** Every line of the source without its comments, and with string contents replaced by `L`. */
export function stripSource(source: string): string[] {
  const state: ScanState = { inBlockComment: false, inTemplate: false };
  return source.split('\n').map((raw) => stripLine(raw, state).replace(/\s+/g, ' ').trim());
}

/** Code lines worth comparing, with their original line number and token count. */
export function normalizeSource(source: string): CodeLine[] {
  const result: CodeLine[] = [];
  let previous = '';
  stripSource(source).forEach((text, index) => {
    if (text === '' || text === previous || IMPORT_LINE.test(text) || PUNCTUATION_ONLY.test(text)) return;
    previous = text;
    result.push({ line: index + 1, text, tokens: (text.match(TOKEN) ?? []).length });
  });
  return result;
}

/** One line without comments, with every string literal replaced by `L`. */
function stripLine(raw: string, state: ScanState): string {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const char = raw.charAt(i);
    const next = raw.charAt(i + 1);
    if (state.inBlockComment) {
      if (char === '*' && next === '/') {
        state.inBlockComment = false;
        i++;
      }
    } else if (state.inTemplate) {
      const end = closingQuote(raw, i, '`');
      if (end === -1) return out;
      state.inTemplate = false;
      out += 'L';
      i = end;
    } else if (char === '/' && next === '*') {
      state.inBlockComment = true;
      i++;
    } else if (char === '/' && next === '/') {
      return out;
    } else if (char === '"' || char === "'" || char === '`') {
      const end = closingQuote(raw, i + 1, char);
      if (end === -1) {
        state.inTemplate = char === '`';
        return `${out}L`;
      }
      out += 'L';
      i = end;
    } else {
      out += char;
    }
  }
  return out;
}

/** Index of the closing quote, honouring backslash escapes; -1 when the line ends first. */
function closingQuote(raw: string, from: number, quote: string): number {
  for (let i = from; i < raw.length; i++) {
    if (raw.charAt(i) === '\\') i++;
    else if (raw.charAt(i) === quote) return i;
  }
  return -1;
}

/** Every duplicated block, with one of the places that repeat it. */
export function detectDuplication(sources: ReadonlyMap<string, string>, options: DuplicationOptions): DuplicatedBlock[] {
  const normalized = new Map([...sources].map(([file, source]) => [file, normalizeSource(source)]));
  const found: Array<CodeBlock & { twin: Position }> = [];
  for (const [file, starts] of duplicatedWindows(normalized, options)) {
    found.push(...mergeWindows(file, starts, normalized.get(file) ?? [], options.minLines));
  }
  found.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.startLine - b.startLine));
  return found.map(({ twin: [file, index], ...block }) => {
    const line = normalized.get(file)?.[index]?.line ?? 0;
    const copy = found.find((other) => other.file === file && other.startLine <= line && line <= other.endLine);
    return { ...block, copyOf: { file, startLine: copy?.startLine ?? line, endLine: copy?.endLine ?? line } };
  });
}

/** A file and an index into its normalized lines. */
type Position = [string, number];

/** Start index of every window whose hash appears more than once, with another place it appears. */
function duplicatedWindows(
  normalized: Map<string, CodeLine[]>,
  { minLines, minTokens }: DuplicationOptions,
): Map<string, Map<number, Position>> {
  const occurrences = new Map<string, Position[]>();
  for (const [file, lines] of normalized) {
    for (let start = 0; start + minLines <= lines.length; start++) {
      const window = lines.slice(start, start + minLines);
      if (window.reduce((sum, line) => sum + line.tokens, 0) < minTokens) continue;
      const key = createHash('sha1').update(window.map((line) => line.text).join('\n')).digest('base64');
      const seen = occurrences.get(key) ?? [];
      seen.push([file, start]);
      occurrences.set(key, seen);
    }
  }
  const starts = new Map<string, Map<number, Position>>();
  for (const seen of occurrences.values()) {
    const [first, second] = seen;
    if (!first || !second) continue;
    for (const position of seen) {
      const inFile = starts.get(position[0]) ?? new Map<number, Position>();
      starts.set(position[0], inFile.set(position[1], position === first ? second : first));
    }
  }
  return starts;
}

/** Overlapping or adjacent windows become one block with physical line numbers. */
function mergeWindows(
  file: string,
  starts: Map<number, Position>,
  lines: CodeLine[],
  minLines: number,
): Array<CodeBlock & { twin: Position }> {
  const blocks: Array<CodeBlock & { twin: Position }> = [];
  let last = Number.NEGATIVE_INFINITY;
  for (const [start, twin] of [...starts].sort(([a], [b]) => a - b)) {
    const endLine = lines[start + minLines - 1]?.line ?? 0;
    const open = blocks.at(-1);
    if (open && start <= last + minLines) open.endLine = endLine;
    else blocks.push({ file, startLine: lines[start]?.line ?? 0, endLine, twin });
    last = start;
  }
  return blocks;
}
