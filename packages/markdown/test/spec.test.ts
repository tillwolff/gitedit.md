import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import spec from 'commonmark-spec';
import { buildSourceMap, detectRawSyntax, extractHeadings, parse, scanFrontMatter, type ParsedDocument } from '../src/index';
import { positionProblems } from './helpers';

/** Everything derived from a parse stays inside the text and in order. */
function derivedProblems(doc: ParsedDocument): string[] {
  const len = doc.text.length;
  const problems = positionProblems(doc.mdast, len);
  const inside = (what: string, r: { from: number; to: number } | null | undefined): void => {
    if (r && (r.from < 0 || r.to < r.from || r.to > len)) problems.push(`${what} ${r.from}..${r.to}`);
  };
  let prev = 0;
  for (const b of doc.blocks) {
    inside(`block ${b.kind}`, b.range);
    if (b.range.from < prev) problems.push(`block overlap at ${b.range.from}`);
    prev = b.range.to;
  }
  const map = buildSourceMap(doc);
  for (const l of map.links) {
    inside(`link ${l.kind}`, l.range);
    inside('dest', l.destRange);
    inside('title', l.titleRange);
    inside('text', l.textRange);
    if (l.destRange && l.dest !== doc.text.slice(l.destRange.from, l.destRange.to)) problems.push(`dest mismatch ${l.dest}`);
    if (l.destRange && (l.destRange.from < l.range.from || l.destRange.to > l.range.to)) problems.push(`dest outside link ${l.dest}`);
  }
  for (const d of map.definitions) {
    inside('definition', d.range);
    inside('definition dest', d.destRange);
  }
  for (const h of extractHeadings(doc)) inside('heading', h.contentRange);
  let rprev = 0;
  for (const r of detectRawSyntax(doc)) {
    inside(`raw ${r.detector}`, r.range);
    if (r.range.from < rprev) problems.push(`raw overlap ${r.detector}`);
    rprev = r.range.to;
  }
  return problems;
}

describe('parse totality (NFR-01)', () => {
  it(`parses all ${spec.tests.length} CommonMark spec examples with sane positions`, () => {
    const failures: string[] = [];
    for (const ex of spec.tests) {
      let problems: string[];
      try {
        problems = derivedProblems(parse(ex.markdown));
        scanFrontMatter(ex.markdown);
      } catch (e) {
        problems = [`threw ${(e as Error).message}`];
      }
      if (problems.length > 0) failures.push(`#${ex.number}: ${problems.slice(0, 3).join('; ')}`);
    }
    expect(failures).toEqual([]);
  });

  it('every spec example with dollar signs and math still parses (math injected)', () => {
    const failures: string[] = [];
    for (const ex of spec.tests) {
      const md = ex.markdown.replace(/a/g, '$a$').replace(/b/g, '$$b$$').replace(/c/g, '$`c`$');
      try {
        const problems = derivedProblems(parse(md));
        if (problems.length > 0) failures.push(`#${ex.number}: ${problems[0]}`);
      } catch (e) {
        failures.push(`#${ex.number}: threw ${(e as Error).message}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('never throws and keeps positions sane on arbitrary input (property)', () => {
    const unit = fc.constantFrom(
      '#',
      ' ',
      '\n',
      '-',
      '*',
      '_',
      '`',
      '$',
      '\\',
      '>',
      '[',
      ']',
      '(',
      ')',
      '<',
      '>',
      '|',
      'a',
      'é',
      '!',
      ':',
      '/',
      '{',
      '}',
      '%',
      '~',
      '=',
      '"',
      '1',
      '\t',
      '😀',
    );
    fc.assert(
      fc.property(fc.string({ unit, maxLength: 240 }), (s) => {
        expect(derivedProblems(parse(s))).toEqual([]);
      }),
      { numRuns: 400 },
    );
  });

  it('handles front matter shaped inputs', () => {
    const unit = fc.constantFrom('---', '\n', 'a: 1', 'b: [x, y]', '"q"', '  - z', '...', '#', ' ', 'title: T');
    fc.assert(
      fc.property(fc.array(unit, { maxLength: 12 }), (parts) => {
        const s = parts.join('');
        const doc = parse(s);
        expect(derivedProblems(doc)).toEqual([]);
        const scan = scanFrontMatter(s);
        expect(scan.present).toBe(doc.frontMatter !== null);
        expect(scan.range).toEqual(doc.frontMatter?.range ?? null);
      }),
      { numRuns: 300 },
    );
  });
});
