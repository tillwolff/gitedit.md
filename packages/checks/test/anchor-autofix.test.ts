import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { applyEdits, mapRange, normalizeEdits, type TextEdit } from '@gitedit/text';
import { checkPage, planAutofix, planFix, quoteAt, quoteHolds, reanchor, type Problem } from '../src/index';
import { ctxOf, fakeEngine } from './helpers';

/** Anchoring and autofix planning (CONTRACTS 3.7; FR-CHECK-03, FR-CHECK-08, FR-CHECK-09). */

const CONFIG = JSON.stringify({ terminology: [{ use: 'GitHub', avoid: ['Github'] }] });
const problemsOf = (text: string) => checkPage({ path: 'docs/a.md', text }, ctxOf({ config: CONFIG, spelling: fakeEngine() }));

describe('quoteAt', () => {
  it('keeps up to 32 units of context and never cuts a surrogate pair', () => {
    const text = `${'a'.repeat(40)}TARGET${'b'.repeat(40)}`;
    expect(quoteAt(text, 40, 46)).toEqual({ prefix: 'a'.repeat(32), exact: 'TARGET', suffix: 'b'.repeat(32) });
    const emoji = `😀${'x'.repeat(31)}T${'y'.repeat(31)}😀`;
    const q = quoteAt(emoji, 33, 34);
    expect(q.prefix).toBe('x'.repeat(31));
    expect(q.suffix).toBe('y'.repeat(31));
    expect(quoteAt('abc', 0, 0)).toEqual({ prefix: '', exact: '', suffix: 'abc' });
  });
});

describe('reanchor', () => {
  const text = 'Intro line.\n\nEvery tag runs through the same pipline today.\n';
  const p = problemsOf(text).find((x) => x.rule === 'spelling/misspelled' && x.quote.exact === 'pipline')!;

  it('maps through edits before the problem and moves its fixes along', () => {
    const edits: TextEdit[] = [{ from: 0, to: 0, insert: 'New first line.\n' }];
    const next = applyEdits(text, edits);
    const r = reanchor(p, edits, next)!;
    expect(next.slice(r.from, r.to)).toBe('pipline');
    expect(r.from).toBe(p.from + 16);
    expect(applyEdits(next, planFix(next, r, 0)!)).toBe(next.replace('pipline', 'pipeline'));
    expect(r.id).toBe(p.id);
  });

  it('is unchanged by edits after the problem', () => {
    const edits: TextEdit[] = [{ from: text.length, to: text.length, insert: 'More.\n' }];
    expect(reanchor(p, edits, applyEdits(text, edits))).toMatchObject({ from: p.from, to: p.to });
  });

  it('finds the quote again when the edit batch does not describe the change (external reload)', () => {
    const next = `Inserted paragraph.\n\n${text}`;
    const r = reanchor(p, [], next)!;
    expect(next.slice(r.from, r.to)).toBe('pipline');
  });

  it('returns null when the quoted text was edited away', () => {
    const from = text.indexOf('pipline');
    const edits: TextEdit[] = [{ from, to: from + 7, insert: 'pipeline' }];
    expect(reanchor(p, edits, applyEdits(text, edits))).toBeNull();
  });

  it('keeps page-level problems', () => {
    const page = { from: 0, to: 0, quote: { prefix: '', exact: '', suffix: 'x' } };
    expect(reanchor(page, [{ from: 0, to: 0, insert: 'abc' }], 'abcx')).toBe(page);
  });

  it('property: anchors survive random edits elsewhere (mapped range, same text); next to them only while the quote holds', () => {
    const base = 'Alpha the the beta.\n\nGamma Github delta pipline.\n\nEpsilon  \n';
    const problems = problemsOf(base).filter((x) => x.from < x.to);
    expect(problems.length).toBeGreaterThanOrEqual(4);
    const edit = fc.tuple(fc.nat({ max: base.length }), fc.nat({ max: 6 }), fc.string({ maxLength: 6 }));
    fc.assert(
      fc.property(fc.constantFrom(...problems), fc.array(edit, { maxLength: 5 }), (prob, raw) => {
        // Edits that do not touch [from, to) of the problem, made non-overlapping.
        const sorted = raw
          .map(([from, len, insert]) => ({ from, to: Math.min(base.length, from + len), insert }))
          .filter((e) => e.to <= prob.from || e.from >= prob.to)
          .sort((a, b) => a.from - b.from || a.to - b.to);
        const edits: TextEdit[] = [];
        let prevTo = -1;
        for (const e of sorted) {
          if (e.from < prevTo || (e.from === prevTo && e.from === e.to)) continue;
          edits.push(e);
          prevTo = e.to;
        }
        const next = applyEdits(base, edits);
        const r = reanchor(prob, edits, next);
        const mapped = mapRange(normalizeEdits(edits), { from: prob.from, to: prob.to });
        expect(next.slice(mapped.from, mapped.to)).toBe(prob.quote.exact);
        // Where the quote still holds the problem stays at the mapped range; otherwise it is outdated or found again
        // only where the quote holds.
        const holds = quoteHolds(next, mapped.from, mapped.to, prob.quote);
        expect(!holds || (r !== null && r.from === mapped.from && r.to === mapped.to)).toBe(true);
        expect(r === null || quoteHolds(next, r.from, r.to, prob.quote)).toBe(true);
        // Edits that keep their distance (outside the quote context) never lose a problem.
        const far = edits.every((e) => e.to < prob.from - prob.quote.prefix.length || e.from > prob.to + prob.quote.suffix.length);
        expect(!far || r !== null).toBe(true);
        const fixesMoved = r === null || r.fixes.every((f) => f.edits.every((e) => e.from - r.from === f.edits[0]!.from - r.from));
        expect(fixesMoved).toBe(true);
      }),
      { numRuns: 400 },
    );
  });

  it('quoteHolds: the exact text plus the context up to the nearest whitespace (through a line break to the next line)', () => {
    const sample = 'Use the pipline today.\n';
    const from = sample.indexOf('pipline');
    const q = quoteAt(sample, from, from + 7);
    expect(quoteHolds(sample, from, from + 7, q)).toBe(true);
    expect(quoteHolds('Use the piplines today.\n', from, from + 7, q)).toBe(false);
    expect(quoteHolds('Use thepipline today.\n', from - 1, from + 6, q)).toBe(false);
    expect(quoteHolds('Use a pipline today!\n', from - 2, from + 5, q)).toBe(true);
    // At the start (end) of a page with little context, the page must still start (end) there.
    const start = quoteAt('teh rest', 0, 3);
    expect(quoteHolds('teh rest', 0, 3, start)).toBe(true);
    expect(quoteHolds('xteh rest', 1, 4, start)).toBe(false);
    expect(quoteHolds('x teh rest', 2, 5, start)).toBe(false);
    const end = quoteAt('a  \n', 1, 3);
    expect(quoteHolds('a  \n', 1, 3, end)).toBe(true);
    expect(quoteHolds('a  \nb', 1, 3, end)).toBe(false);
  });
});

/**
 * Typing next to a problem changes what the rule would say about it: the old fix must not be applied (regression:
 * Autofix joined sentences, cut URLs short and removed half a new word). Keystrokes are re-anchored one by one like
 * the app does: a lost problem keeps its mapped range and is looked for again at every later step.
 */
describe('edits next to a problem (stale fixes)', () => {
  type Tracked = { p: Problem; lost: boolean };
  const typeAt = (text: string, at: number, typed: string) => {
    let tracked: Tracked[] = problemsOf(text).map((p) => ({ p, lost: false }));
    let cur = text;
    for (let i = 0; i < typed.length; i++) {
      const edits: TextEdit[] = [{ from: at + i, to: at + i, insert: typed[i]! }];
      const next = applyEdits(cur, edits);
      tracked = tracked.map(({ p }) => {
        const r = reanchor(p, edits, next);
        if (r) return { p: r, lost: false };
        const m = mapRange(edits, { from: p.from, to: p.to });
        const delta = m.from - p.from;
        return {
          p: { ...p, ...m, fixes: p.fixes.map((f) => ({ ...f, edits: f.edits.map((e) => ({ ...e, from: e.from + delta, to: e.to + delta })) })) },
          lost: true,
        };
      });
      cur = next;
    }
    const open = tracked.filter((t) => !t.lost).map((t) => t.p);
    return { text: cur, open, autofixed: applyEdits(cur, planAutofix(cur, open).edits) };
  };
  /** The text a fresh check's Autofix produces. */
  const freshAutofix = (text: string) => applyEdits(text, planAutofix(text, problemsOf(text)).edits);

  it('trailing whitespace: typing on after it joins nothing', () => {
    const text = 'End of sentence. \n';
    expect(problemsOf(text).filter((p) => p.rule === 'structure/trailing-whitespace')).toHaveLength(1);
    const r = typeAt(text, text.indexOf('\n'), 'Next sentence.');
    expect(r.text).toBe('End of sentence. Next sentence.\n');
    expect(r.open.filter((p) => p.rule === 'structure/trailing-whitespace')).toEqual([]);
    expect(r.autofixed).toBe(r.text);
    expect(freshAutofix(r.text)).toBe(r.text);
  });

  it('repeated word: a second word that grows into another word is not removed', () => {
    const text = 'We read the the docs.\n';
    const r = typeAt(text, text.indexOf(' docs'), 'me');
    expect(r.text).toBe('We read the theme docs.\n');
    expect(r.open.filter((p) => p.rule === 'spelling/repeated-word')).toEqual([]);
    expect(r.autofixed).toBe(r.text);
  });

  it('bare URL: an extended URL is not cut short (also behind a dot that ends the sentence)', () => {
    const text = 'See https://example.com for details.\n';
    const r = typeAt(text, text.indexOf(' for'), '/guide');
    expect(r.open.filter((p) => p.rule === 'structure/bare-url')).toEqual([]);
    expect(r.autofixed).toBe(r.text);
    expect(freshAutofix(r.text)).toBe('See <https://example.com/guide> for details.\n');
    const dot = 'Visit https://example.com.\n';
    const d = typeAt(dot, dot.indexOf('.\n') + 1, 'com');
    expect(d.text).toBe('Visit https://example.com.com\n');
    expect(d.open.filter((p) => p.rule === 'structure/bare-url')).toEqual([]);
    expect(d.autofixed).toBe(d.text);
  });

  it('keeps problems when the typing is not next to them, and reopens one when the change is undone', () => {
    const text = 'We read the the docs. \n';
    const far = typeAt(text, 0, 'Then ');
    expect(far.open.map((p) => p.rule)).toEqual(['spelling/repeated-word', 'structure/trailing-whitespace']);
    expect(far.autofixed).toBe('Then We read the docs.\n');
    // Typing on the next line decides whether trailing spaces are a line break: that makes them stale too.
    const brk = 'A line  \n\n';
    expect(problemsOf(brk).map((p) => p.rule)).toEqual(['structure/trailing-whitespace']);
    const cont = typeAt(brk, brk.length - 1, 'more');
    expect(cont.text).toBe('A line  \nmore\n');
    expect(cont.open).toEqual([]);
    expect(freshAutofix(cont.text)).toBe(cont.text);
    // Typing a letter right after "the the" loses the problem; deleting it again brings it back.
    const p = problemsOf(text).find((x) => x.rule === 'spelling/repeated-word')!;
    const at = p.to;
    const typed: TextEdit[] = [{ from: at, to: at, insert: 'm' }];
    const t1 = applyEdits(text, typed);
    expect(reanchor(p, typed, t1)).toBeNull();
    const lost = { ...p }; // the mapped range is the same: the insertion is after it
    const undo: TextEdit[] = [{ from: at, to: at + 1, insert: '' }];
    expect(reanchor(lost, undo, applyEdits(t1, undo))).toMatchObject({ from: p.from, to: p.to });
  });

  it('planFix refuses a fix whose neighbouring characters changed, even without re-anchoring', () => {
    const text = 'See https://example.com for details.\n';
    const p = problemsOf(text).find((x) => x.rule === 'structure/bare-url')!;
    expect(planFix(text, p, 0)).not.toBeNull();
    expect(planFix(text.replace('.com for', '.com/guide'), p, 0)).toBeNull();
    expect(planFix(text.replace('See https', 'Seehttps'), p, 0)).toBeNull();
  });

  it('property: typing next to a problem never lets Autofix change more than a fresh check would', () => {
    const piece = fc.constantFrom('the the ', 'Github ', 'word ', ' \n', '\n', 'https://x.example/a ', 'mail@x.example ', 'pipline ', 'docs. ', 'end.\n');
    // Plain typing: letters, digits, spaces and the punctuation that changes words and URLs (no Markdown syntax).
    const typed = fc.string({ unit: fc.constantFrom('a', 'm', 'Z', '1', ' ', '.', ',', '/', '-', "'", 'é'), minLength: 1, maxLength: 4 });
    fc.assert(
      fc.property(
        fc.array(piece, { minLength: 1, maxLength: 12 }).map((a) => a.join('')),
        fc.nat(),
        fc.boolean(),
        fc.boolean(),
        typed,
        (text, pick, atEnd, replace, insert) => {
          const problems = problemsOf(text).filter((p) => p.from < p.to && p.fixes.some((f) => f.autofix));
          if (problems.length === 0) return;
          const target = problems[pick % problems.length]!;
          const at = atEnd ? target.to : target.from;
          // An insertion at the edge, or a replacement of the character just outside it.
          const edit: TextEdit = replace
            ? atEnd
              ? { from: at, to: Math.min(text.length, at + 1), insert }
              : { from: Math.max(0, at - 1), to: at, insert }
            : { from: at, to: at, insert };
          const next = applyEdits(text, [edit]);
          // The problem the edit is next to. (An edit can also change the Markdown structure around other problems,
          // e.g. a `-` line under a paragraph makes it a heading; no text anchor sees that, a new check run does.)
          const moved = reanchor(target, [edit], next);
          const stale = planAutofix(next, moved ? [moved] : []);
          const fresh = problemsOf(next);
          const allowed = new Set<string>();
          for (const p of fresh) {
            const i = p.fixes.findIndex((f) => f.autofix);
            const edits = i >= 0 ? planFix(next, p, i) : null;
            for (const e of edits ?? []) allowed.add(JSON.stringify([e.from, e.to, e.insert]));
          }
          expect(stale.edits.filter((e) => !allowed.has(JSON.stringify([e.from, e.to, e.insert])))).toEqual([]);
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe('planFix', () => {
  it('returns sorted edits when the quote matches, null when stale', () => {
    const text = 'Push the the button.\n';
    const p = problemsOf(text).find((x) => x.rule === 'spelling/repeated-word')!;
    expect(planFix(text, p, 0)).toEqual([{ from: 8, to: 12, insert: '' }]);
    expect(planFix('Push the THE button.\n', p, 0)).toBeNull();
    expect(planFix(text, p, 5)).toBeNull();
  });

  it('verifies characters a fix touches outside the problem range against the quote context', () => {
    const text = 'Use [a].\n\n[a]: a.md\n[unused]: b.md\nTail\n';
    const p = problemsOf(text).find((x) => x.rule === 'link/unused-definition')!;
    expect(applyEdits(text, planFix(text, p, 0)!)).toBe('Use [a].\n\n[a]: a.md\nTail\n');
    // The line break after the definition is gone: the context no longer matches, so the fix is stale.
    const joined = text.replace('b.md\nTail', 'b.mdXTail');
    expect(planFix(joined, p, 0)).toBeNull();
  });
});

describe('planAutofix', () => {
  it('applies the autofix of every problem that has one, in document order, skipping stale ones', () => {
    // One trailing space (two before a continuation line would be a hard break, never reported).
    const text = 'The the Github docs. \nSee https://example.com and the pipline.\n';
    const problems = problemsOf(text);
    const auto = problems.filter((p) => p.fixes.some((f) => f.autofix));
    expect(auto.map((p) => p.rule)).toEqual(['spelling/repeated-word', 'terms/glossary', 'structure/trailing-whitespace', 'structure/bare-url']);
    const plan = planAutofix(text, problems);
    expect(plan.fixed).toEqual(auto.map((p) => p.id));
    expect(plan.skipped).toEqual([]);
    expect(applyEdits(text, plan.edits)).toBe('The GitHub docs.\nSee <https://example.com> and the pipline.\n');
    const stale = planAutofix(text.replace('Github', 'Gitlab'), problems);
    expect(stale.skipped).toEqual([auto[1]!.id]);
  });

  it('drops a fix that overlaps an earlier one', () => {
    const p = (id: string, from: number, to: number, edits: TextEdit[]): Problem =>
      ({ id, from, to, quote: quoteAt('abcdef', from, to), fixes: [{ label: 'x', edits, autofix: true }] }) as unknown as Problem;
    const a = p('a', 0, 3, [{ from: 1, to: 3, insert: 'X' }]);
    const b = p('b', 2, 4, [{ from: 2, to: 4, insert: 'Y' }]);
    const c = p('c', 4, 5, [{ from: 4, to: 4, insert: 'Z' }]);
    const d = p('d', 4, 6, [{ from: 4, to: 4, insert: 'W' }]);
    const plan = planAutofix('abcdef', [d, c, b, a]);
    expect(plan.fixed).toEqual(['a', 'c']);
    expect(plan.skipped).toEqual(['b', 'd']);
    expect(applyEdits('abcdef', plan.edits)).toBe('aXdZef');
  });

  it('property: edits never overlap and apply cleanly; fixed and skipped are disjoint autofixable ids', () => {
    const piece = fc.constantFrom(
      'the ',
      'the the ',
      'Github ',
      'word ',
      '  \n',
      '\n',
      'https://x.example/a ',
      'mail@x.example ',
      '**bold** ',
      '`code` ',
      '> ',
      '- ',
      'pipline ',
      'a\tb\t\n',
    );
    fc.assert(
      fc.property(
        fc.array(piece, { maxLength: 30 }).map((a) => a.join('')),
        fc.array(fc.nat({ max: 200 }), { maxLength: 3 }),
        (text, cuts) => {
          const problems = problemsOf(text);
          // Also plan against a slightly changed text to exercise stale fixes.
          const changed = cuts.reduce((t, c) => (c < t.length ? t.slice(0, c) + t.slice(c + 1) : t), text);
          for (const target of [text, changed]) {
            const plan = planAutofix(target, problems);
            expect(() => normalizeEdits(plan.edits, target.length)).not.toThrow();
            for (let i = 1; i < plan.edits.length; i++) {
              const a = plan.edits[i - 1]!;
              const b = plan.edits[i]!;
              expect(b.from).toBeGreaterThanOrEqual(a.to);
              expect(a.from === a.to && b.from === b.to && a.from === b.from).toBe(false);
            }
            const out = applyEdits(target, plan.edits);
            expect(typeof out).toBe('string');
            const ids = new Set(problems.filter((p) => p.fixes.some((f) => f.autofix)).map((p) => p.id));
            for (const id of [...plan.fixed, ...plan.skipped]) expect(ids.has(id)).toBe(true);
            expect(plan.fixed.filter((id) => plan.skipped.includes(id))).toEqual([]);
            // Against the text the problems came from, every autofixable problem is either fixed or skipped.
            expect(target !== text || plan.fixed.length + plan.skipped.length === ids.size).toBe(true);
          }
        },
      ),
      { numRuns: 300 },
    );
  });
});
