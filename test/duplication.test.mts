import assert from 'node:assert/strict';
import { test } from 'node:test';
import { detectDuplication, normalizeSource, stripSource } from '../template/scripts/quality-gate/duplication.mts';

test('normalizeSource drops comments, blanks, imports and punctuation, and anonymizes strings', () => {
  const source = [
    "import { a } from './a';",
    '// comment',
    'const url = "http://example.com"; // trailing',
    '/* block',
    "   comment */ const y = 'z';",
    '}',
    'const t = `multi',
    'line`;',
    '',
  ].join('\n');
  const lines = normalizeSource(source);
  assert.deepEqual(
    lines.map(({ line, text }) => [line, text]),
    [
      [3, 'const url = L;'],
      [5, 'const y = L;'],
      [7, 'const t = L'],
    ],
  );
  assert.equal(lines[0]?.tokens, 5);
});

test('stripSource tells a regular expression from a division and a tag, and keeps the line numbers', () => {
  const strip = (source: string, literals?: 'keep'): string => stripSource(source, literals).join('\n');
  for (const regex of ['/\\/*$/', '/`/g', "/['\"]/", '/[/*]/u', '/\\//']) {
    for (const before of ['x.replace(', 'const r = ', 'return ', '', 'a && ', '() => ']) assert.equal(strip(`${before}${regex}; next()`), `${before}L; next()`, before + regex);
  }
  assert.equal(strip("a / 2; b = 'x/y'; (c) / d[0] / e; // 'f"), 'a / 2; b = L; (c) / d[0] / e;');
  assert.equal(strip("<b>it</b> <i /> {'x'}\n/>\n{/* y */}"), '<b>it</b> <i /> {L}\n/>\n{ }');
  assert.equal(strip('// one\rtwo();\n/* a\nb */ three();\n`c\nd`.four();'), 'two();\n\nthree();\nL\n.four();');
  assert.equal(strip("'it\nnext(); /* open\nend"), 'L\nnext();\n');
  assert.equal(strip("a(`<b>${x.map((y) => `<i>it's ${y}</i>`).join('')}</b>`); b('c')"), 'a(L); b(L)');
  assert.equal(strip('`${ { a: { b: 1 } }.a.b }`; c(); `$` + `\\`${d}`; e()'), 'L; c(); L + L; e()');
  assert.equal(strip('`a\n${b /* ` */}\nc`; d()'), 'L\n\n; d()');
  assert.equal(strip("`${'x'}//`; // y", 'keep'), "`${'x'}//`;");
  assert.equal(strip('`test.only(${x} test.only(`; y()'), 'L; y()', 'text that looks like code');
  assert.equal(strip("a('/* x */', `\n * y`); // z", 'keep'), "a('/* x */', `\n* y`);");
  assert.equal(strip(`${'`'}${'x\n'.repeat(500_000)}${'`'}; end`).length, 500_006, 'a long template does not exhaust the stack');
});

test('normalizeSource collapses identical consecutive lines and ignores indentation', () => {
  const lines = normalizeSource('  a();\na();\n\ta();\n  b();\n');
  assert.deepEqual(
    lines.map(({ text }) => text),
    ['a();', 'b();'],
  );
});

const block = (prefix: string): string =>
  Array.from({ length: 12 }, (_, i) => `const ${prefix}${i} = compute(alpha${i}, beta${i}) + ${i};`).join('\n');

test('detectDuplication finds a block copied between files and merges overlapping windows', () => {
  const sources = new Map([
    ['src/a.ts', `export const a = 1;\n${block('v')}\n`],
    ['src/b.ts', `export const b = 2;\n  ${block('v').split('\n').join('\n  // note\n  ')}\nexport const end = 3;\n`],
  ]);
  const result = detectDuplication(sources, { minLines: 5, minTokens: 10 });
  const a = { file: 'src/a.ts', startLine: 2, endLine: 13 };
  const b = { file: 'src/b.ts', startLine: 2, endLine: 24 };
  assert.deepEqual(result, [{ ...a, copyOf: b }, { ...b, copyOf: a }]);
});

test('detectDuplication points a copy inside one file at the other place', () => {
  const source = `${block('v')}\nconst between = 1;\n${block('v')}\n`;
  const result = detectDuplication(new Map([['src/a.ts', source]]), { minLines: 5, minTokens: 10 });
  const first = { file: 'src/a.ts', startLine: 1, endLine: 12 };
  const second = { file: 'src/a.ts', startLine: 14, endLine: 25 };
  assert.deepEqual(result, [{ ...first, copyOf: second }, { ...second, copyOf: first }]);
});

test('detectDuplication respects the token threshold and reports nothing for distinct code', () => {
  const sources = new Map([
    ['src/a.ts', block('v')],
    ['src/b.ts', block('v')],
    ['src/c.ts', block('w')],
  ]);
  assert.equal(detectDuplication(sources, { minLines: 5, minTokens: 1000 }).length, 0);
  assert.equal(detectDuplication(new Map([['src/c.ts', block('w')]]), { minLines: 5, minTokens: 10 }).length, 0);
  assert.equal(detectDuplication(sources, { minLines: 5, minTokens: 10 }).length, 2);
});

test('detectDuplication handles empty input', () => {
  assert.deepEqual(detectDuplication(new Map(), { minLines: 10, minTokens: 100 }), []);
});
