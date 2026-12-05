import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { maskSecret, scanConflicts } from '../src/index';
import { check, covered } from './helpers';

/** Safety rules (FR-CHECK-18): conflict markers and secrets. */

describe('safety/conflict-marker', () => {
  it('reports one problem per conflict on its first line, with the other markers related', () => {
    const text = 'Intro\n<<<<<<< HEAD\nours\n||||||| base\nold\n=======\ntheirs\n>>>>>>> feature/x\nMiddle\n<<<<<<< HEAD\na\n=======\nb\n>>>>>>> main\n';
    const ps = check(text, 'safety/conflict-marker');
    expect(ps.map((p) => [covered(text, p), p.severity, p.message, p.line])).toEqual([
      ['<<<<<<< HEAD', 'error', 'Merge conflict markers are still in the page.', 2],
      ['<<<<<<< HEAD', 'error', 'Merge conflict markers are still in the page.', 10],
    ]);
    expect(ps[0]!.related!.map((r) => [text.slice(r.from, r.to), r.message])).toEqual([
      ['||||||| base', 'The common version starts here.'],
      ['=======', 'The other side of the conflict starts here.'],
      ['>>>>>>> feature/x', 'The conflict ends here.'],
    ]);
  });

  it('reports markers inside a fenced code block as a warning (an example), and a lone end marker as an error', () => {
    const text = '```\n<<<<<<< ours\nx\n=======\ny\n>>>>>>> theirs\n```\n\n>>>>>>> stray\n';
    expect(check(text, 'safety/conflict-marker').map((p) => [covered(text, p), p.severity, p.message])).toEqual([
      ['<<<<<<< ours', 'warning', 'Conflict markers in a code block. If this is an example, ignore it.'],
      ['>>>>>>> stray', 'error', 'A merge conflict marker is still in the page.'],
    ]);
  });

  it('keeps it an error when the conflict is not wholly inside one fenced block', () => {
    // A real conflict where each side changed the fence: the first marker is outside any code.
    const across = '<<<<<<< HEAD\n```js\nconst a = 1;\n=======\n```ts\nconst a = 2;\n>>>>>>> main\n```\n';
    expect(check(across, 'safety/conflict-marker').map((p) => [covered(across, p), p.severity])).toEqual([['<<<<<<< HEAD', 'error']]);
    // Markers in two different blocks.
    const split = '```\n<<<<<<< HEAD\n```\n\n```\n=======\n>>>>>>> main\n```\n';
    expect(check(split, 'safety/conflict-marker').map((p) => p.severity)).toEqual(['error']);
    // Tilde fences and an unclosed fence at the end of the page count as code blocks too; a lone marker in code is an example.
    const tilde = '~~~diff\n<<<<<<< ours\na\n=======\nb\n>>>>>>> theirs\n~~~\n\n```\n>>>>>>> stray';
    expect(check(tilde, 'safety/conflict-marker').map((p) => [covered(tilde, p), p.severity, p.message])).toEqual([
      ['<<<<<<< ours', 'warning', 'Conflict markers in a code block. If this is an example, ignore it.'],
      ['>>>>>>> stray', 'warning', 'Conflict markers in a code block. If this is an example, ignore it.'],
    ]);
  });

  it('demotes from the configured severity', () => {
    const text = '```\n<<<<<<< ours\nx\n=======\ny\n>>>>>>> theirs\n```\n';
    const config = JSON.stringify({ rules: { 'safety/conflict-marker': 'warning' } });
    expect(check(text, 'safety/conflict-marker', { config }).map((p) => p.severity)).toEqual(['info']);
  });

  it('only at line starts and seven characters or more; ======= alone is a heading underline', () => {
    const text = 'Title\n=======\n\nOther\n============\n\n <<<<<<< indented\n<<<<<< six\ntext <<<<<<< inline\n<<<<<<<<x\n>>>>>> six\n> >>>>>>> quoted\n';
    expect(check(text, 'safety/conflict-marker')).toEqual([]);
  });

  it('finds longer markers too, as git writes them with the conflict-marker-size attribute', () => {
    // A repository sets the attribute for pages with `=======` lines of their own (setext heading underlines).
    // Regression: only markers of exactly seven characters were found, so the commit checks let these through.
    const m = (c: string) => c.repeat(32);
    const text = `Intro\n${m('<')} Updated upstream\nTitle\n=======\nours\n${m('|')} Stash base\nold\n${m('=')}\ntheirs\n>>>>>>> an example\n${m('>')} Stashed changes\n`;
    const ps = check(text, 'safety/conflict-marker');
    expect(ps.map((p) => [covered(text, p), p.severity, p.message, p.line])).toEqual([
      [`${m('<')} Updated upstream`, 'error', 'Merge conflict markers are still in the page.', 2],
    ]);
    // The markers of a conflict are as long as its first one: the heading underline and the shorter line in it are text.
    expect(ps[0]!.related!.map((r) => [text.slice(r.from, r.to), r.message])).toEqual([
      [`${m('|')} Stash base`, 'The common version starts here.'],
      [m('='), 'The other side of the conflict starts here.'],
      [`${m('>')} Stashed changes`, 'The conflict ends here.'],
    ]);
    const eight = '<<<<<<<< ours\na\n========\nb\n>>>>>>>> theirs\n\n>>>>>>>> stray\n';
    expect(check(eight, 'safety/conflict-marker').map((p) => [covered(eight, p), p.message, p.related?.length ?? 0])).toEqual([
      ['<<<<<<<< ours', 'Merge conflict markers are still in the page.', 2],
      ['>>>>>>>> stray', 'A merge conflict marker is still in the page.', 0],
    ]);
  });

  // Regression: any run of eight or more opened a conflict of that length that took only markers as long as itself,
  // so an arrow drawn with `<`, never closed, made every later real conflict its text.
  it('takes a run longer than seven as a marker only when an opening and a later closing marker of that length are in the page', () => {
    const art = '# Data flow\n\n```\n<<<<<<<<<<<<<<<<<<<<\nresponses go back\n```\n\n<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> main\n';
    expect(check(art, 'safety/conflict-marker').map((p) => [covered(art, p), p.severity, p.message, p.line, p.related?.length ?? 0])).toEqual([
      ['<<<<<<< HEAD', 'error', 'Merge conflict markers are still in the page.', 8, 2],
    ]);
    const heading = '# Data flow\n\n```\n<<<<<<<<<<<<<<<<<<<<\n```\n\n<<<<<<< HEAD\nMine title\n=======\nTheir title\n>>>>>>> main\n';
    expect(check(heading, 'structure/multiple-h1')).toEqual([]);
    // A reply quoted eight levels deep and a row of `>` in a code block.
    const quoted = '>>>>>>>> deeply quoted reply\n\n```\n>>>>>>>>>>>>>>>>>>>>\n```\n';
    expect(check(quoted, 'safety/conflict-marker')).toEqual([]);
  });

  it('reports longer markers left over from a conflict resolved by hand with its middle line deleted', () => {
    // Regression: a length above seven counted only with an opening, a `=======` and a closing line of it, so deleting
    // the middle line (and keeping both sides) left the conflict's markers unreported in repositories with longer
    // markers; the same page with seven-character markers is reported.
    const m = (c: string) => c.repeat(32);
    const both = `# Legacy\n\n${m('<')} Updated upstream\nFrom Priya.\nFrom Maria.\n${m('>')} Stashed changes\n`;
    expect(check(both, 'safety/conflict-marker').map((p) => [covered(both, p), p.severity, p.message, p.related?.length ?? 0])).toEqual([
      [`${m('<')} Updated upstream`, 'error', 'Merge conflict markers are still in the page.', 1],
    ]);
    // A closing line of that length before the opening, or an arrow drawn with `<` and one with `>` of other lengths,
    // are still text.
    const art = `# Flow\n\n\`\`\`\n${'>'.repeat(20)} request\n${'<'.repeat(20)} response\n${'<'.repeat(12)}\n${'>'.repeat(14)}\n\`\`\`\n`;
    expect(check(art, 'safety/conflict-marker')).toEqual([]);
  });

  it('takes a `<` row above a `>` row of one length above seven as text in a code block and after a label git never writes', () => {
    // Regression: once longer markers counted without their middle line, a diagram's arrows the other way round (the
    // `<` row first) and rows like these in prose were reported as a conflict.
    const art = `# Flow\n\n\`\`\`\n${'<'.repeat(20)} response\n${'>'.repeat(20)} request\n\`\`\`\n`;
    const prose = `# Replies\n\n${'<'.repeat(8)} back to the overview\n\n${'>'.repeat(8)} deeply quoted reply\n`;
    expect([check(art, 'safety/conflict-marker'), check(prose, 'safety/conflict-marker')]).toEqual([[], []]);
    // Outside code, after one of git's labels (HEAD, HEAD with a path after a rename, a branch), the leftover lines are reported.
    for (const label of ['HEAD', 'HEAD:docs/my guide.md', 'feature/x']) {
      const left = `# Legacy\n\n${'<'.repeat(8)} ${label}\nFrom Priya.\nFrom Maria.\n${'>'.repeat(8)} main\n`;
      expect(check(left, 'safety/conflict-marker').map((p) => [covered(left, p), p.severity, p.related?.length ?? 0])).toEqual([
        [`${'<'.repeat(8)} ${label}`, 'error', 1],
      ]);
    }
    // A whole conflict of that length in a code block is still reported, as an example.
    const example = `\`\`\`\n${'<'.repeat(20)} HEAD\na\n${'='.repeat(20)}\nb\n${'>'.repeat(20)} main\n\`\`\`\n`;
    expect(check(example, 'safety/conflict-marker').map((p) => [p.severity, p.related?.length ?? 0])).toEqual([['warning', 2]]);
  });

  it('reports a criss-cross merge conflict in diff3 style once: the common version holds the merge base conflict', () => {
    // Regression: git writes the virtual merge base's own conflict (markers two characters longer) inside the common
    // version; it was reported as a conflict of its own, two problems for one conflict. The page is what git 2.49 writes
    // with merge.conflictStyle=diff3 (and zdiff3) for a criss-cross merge.
    const text =
      '# Page\n\n<<<<<<< HEAD\nB wrote this\n||||||| merged common ancestors\n<<<<<<<<< Temporary merge branch 1\nA wrote this\n' +
      '||||||||| 7346e00\nline\n=========\nB wrote this\n>>>>>>>>> Temporary merge branch 2\n=======\nA wrote this\n>>>>>>> X1\n';
    const ps = check(text, 'safety/conflict-marker');
    expect(ps.map((p) => [covered(text, p), p.severity, p.message, p.line])).toEqual([
      ['<<<<<<< HEAD', 'error', 'Merge conflict markers are still in the page.', 3],
    ]);
    expect(ps[0]!.related!.map((r) => [text.slice(r.from, r.to), r.message])).toEqual([
      ['||||||| merged common ancestors', 'The common version starts here.'],
      ['=======', 'The other side of the conflict starts here.'],
      ['>>>>>>> X1', 'The conflict ends here.'],
    ]);
    // A shorter opening in the common version still starts a conflict of its own (a real one after an unclosed example).
    const m = (c: string) => c.repeat(32);
    const shorter = `${m('<')} Updated upstream\nmine\n${m('|')} Stash base\n<<<<<<< HEAD\n${m('=')}\ntheirs\n${m('>')} Stashed changes\n`;
    expect(check(shorter, 'safety/conflict-marker').map((p) => [covered(shorter, p), p.related?.length ?? 0])).toEqual([
      [`${m('<')} Updated upstream`, 3],
      ['<<<<<<< HEAD', 0],
    ]);
  });

  it('never lets an unclosed example of another length hide a real conflict after it', () => {
    // A page explaining conflicts, in a repository that sets conflict-marker-size=32 for its pages.
    const m = (c: string) => c.repeat(32);
    const text = `# Conflicts\n\nThey start like this:\n\n\`\`\`\n<<<<<<< HEAD\n\`\`\`\n\n${m('<')} Updated upstream\nFrom Priya.\n${m('=')}\nFrom Maria.\n${m('>')} Stashed changes\n`;
    expect(check(text, 'safety/conflict-marker').map((p) => [covered(text, p), p.severity, p.line, p.related?.length ?? 0])).toEqual([
      ['<<<<<<< HEAD', 'warning', 6, 0],
      [`${m('<')} Updated upstream`, 'error', 9, 2],
    ]);
    // An unclosed example inside a 32-character conflict is reported as an example; the conflict keeps its markers.
    const inside = `${m('<')} Updated upstream\n\`\`\`\n<<<<<<< HEAD\n\`\`\`\n${m('=')}\nFrom Maria.\n${m('>')} Stashed changes\n`;
    expect(check(inside, 'safety/conflict-marker').map((p) => [covered(inside, p), p.severity, p.related?.length ?? 0])).toEqual([
      [`${m('<')} Updated upstream`, 'error', 2],
      ['<<<<<<< HEAD', 'warning', 0],
    ]);
  });

  it('never lets an unclosed diff3 example that stops in its common version hide a longer real conflict after it', () => {
    // Regression: while the innermost conflict was in its common version, every longer marker was its text (as git
    // writes a criss-cross merge base's conflict there), so an example cut off there swallowed every later longer conflict.
    const m = (c: string) => c.repeat(32);
    const example = `# Conflicts\n\nIn diff3 style they start like this:\n\n\`\`\`\n<<<<<<< HEAD\nours\n||||||| base\n\`\`\`\n\n`;
    const real = `${m('<')} Updated upstream\nFrom Priya.\n${m('=')}\nFrom Maria.\n${m('>')} Stashed changes\n`;
    const shown = (text: string) => check(text, 'safety/conflict-marker').map((p) => [covered(text, p), p.severity, p.line, p.related?.length ?? 0]);
    expect(shown(example + real)).toEqual([
      ['<<<<<<< HEAD', 'warning', 6, 1],
      [`${m('<')} Updated upstream`, 'error', 11, 2],
    ]);
    // Neither a heading underline in the real conflict nor a seven-character conflict after it makes it the example's text.
    const underlined = real.replace('From Priya.\n', 'Title\n=======\nFrom Priya.\n');
    expect(shown(example + underlined).map((p) => p[0])).toEqual(['<<<<<<< HEAD', `${m('<')} Updated upstream`]);
    const later = `${example}${real}\n<<<<<<< HEAD\nmine\n=======\ntheirs\n>>>>>>> main\n`;
    expect(shown(later).map((p) => p[0])).toEqual(['<<<<<<< HEAD', `${m('<')} Updated upstream`, '<<<<<<< HEAD']);
  });

  it('reports every seven-character opening marker, whatever marker-like lines of any length surround it (property)', () => {
    const run = fc
      .tuple(fc.constantFrom('<', '>', '=', '|'), fc.integer({ min: 6, max: 34 }), fc.constantFrom('', ' x', 'x'))
      .map(([c, n, rest]) => c.repeat(n) + rest);
    const page = fc.array(fc.oneof(run, fc.constantFrom('<<<<<<< HEAD', 'text', '```', '', 'Title')), { maxLength: 12 });
    fc.assert(
      fc.property(page, (ls) => {
        const text = ls.join('\n');
        const opening = ls.flatMap((l, i) => (/^<{7}(?:[ \t]|$)/.test(l) ? [i + 1] : []));
        const reported = new Set(check(text, 'safety/conflict-marker').map((p) => p.line));
        expect(opening.filter((line) => !reported.has(line))).toEqual([]);
      }),
      { numRuns: 500 },
    );
  });
});

describe('safety/conflict-marker with the page conflict-marker-size known from git', () => {
  const m = (c: string, n = 32) => c.repeat(n);
  const shown = (text: string, markerSize?: number) =>
    check(text, 'safety/conflict-marker', markerSize === undefined ? {} : { markerSize }).map((p) => [
      covered(text, p),
      p.severity,
      p.message,
      p.related?.length ?? 0,
    ]);

  it('reports a lone marker of that length: the opening or the closing line left over', () => {
    // Regression: lengths above seven counted only when both an opening and a closing line were in the page, so
    // deleting one of them by hand left the other unreported in repositories that set conflict-marker-size.
    const closing = `# Legacy\n\nFrom Priya.\n${m('=')}\nFrom Maria.\n${m('>')} Stashed changes\n`;
    expect(shown(closing, 32)).toEqual([[`${m('>')} Stashed changes`, 'error', 'A merge conflict marker is still in the page.', 0]]);
    const opening = `# Legacy\n\n${m('<')} Updated upstream\nFrom Priya.\nFrom Maria.\n`;
    expect(shown(opening, 32)).toEqual([[`${m('<')} Updated upstream`, 'error', 'Merge conflict markers are still in the page.', 0]]);
    // Without the length the same lines stay text: a run of 32 alone could be an arrow drawn with `<` or `>`.
    expect([shown(closing), shown(opening)]).toEqual([[], []]);
  });

  it('finds markers shorter than seven, and longer ones only as whole conflicts then', () => {
    // Regression: a repository with conflict-marker-size=3 got git's three-character markers through the checks.
    const text = '# Page\n\n<<< HEAD\nMine\n===\nTheirs\n>>> main\n\n>>> feature/x\n';
    expect(shown(text, 3)).toEqual([
      ['<<< HEAD', 'error', 'Merge conflict markers are still in the page.', 2],
      ['>>> feature/x', 'error', 'A merge conflict marker is still in the page.', 0],
    ]);
    expect(shown(text)).toEqual([]);
    // The setext heading the conflict makes (`Mine` over `===`) is no second title while the conflict is in the page.
    expect(check(text, 'structure/multiple-h1', { markerSize: 3 })).toEqual([]);
    expect(check(text, 'structure/multiple-h1')).toHaveLength(1);
    // Seven characters are longer markers there: a whole conflict of them counts, a lone closing line alone is text.
    expect(shown('<<<<<<< HEAD\na\n=======\nb\n>>>>>>> main\n', 3)).toEqual([['<<<<<<< HEAD', 'error', 'Merge conflict markers are still in the page.', 2]]);
    expect(shown('# Page\n\n>>>>>>> stray\n', 3)).toEqual([]);
  });

  it('still finds the longer markers of a criss-cross merge base and conflicts of a longer length in the page', () => {
    const text =
      `${m('<', 5)} HEAD\nB wrote this\n${m('|', 5)} merged common ancestors\n${m('<', 7)} Temporary merge branch 1\nA wrote this\n` +
      `${m('|', 7)} 7346e00\nline\n${m('=', 7)}\nB wrote this\n${m('>', 7)} Temporary merge branch 2\n${m('=', 5)}\nA wrote this\n${m('>', 5)} X1\n`;
    expect(shown(text, 5)).toEqual([[`${m('<', 5)} HEAD`, 'error', 'Merge conflict markers are still in the page.', 3]]);
    const longer = `${m('<', 40)} HEAD\na\n${m('=', 40)}\nb\n${m('>', 40)} main\n`;
    expect(shown(longer, 32)).toEqual([[`${m('<', 40)} HEAD`, 'error', 'Merge conflict markers are still in the page.', 2]]);
  });

  it('never builds a marker longer than the page (any length git accepts)', () => {
    expect(shown('<<<<<<< HEAD\n', 2 ** 31 - 1)).toEqual([]);
    expect(shown('>>>>>>> main', 'main'.length + 8)).toEqual([]);
  });

  const run = fc
    .tuple(fc.constantFrom('<', '>', '=', '|'), fc.integer({ min: 1, max: 12 }), fc.constantFrom('', ' x', 'x'))
    .map(([c, n, rest]) => c.repeat(n) + rest);
  const page = fc.array(fc.oneof(run, fc.constantFrom('<<<<<<< HEAD', '>>>>>>> main', 'text', '```', '', 'Title')), { maxLength: 12 });

  it('treats a known length of seven as no length known (property)', () => {
    fc.assert(
      fc.property(page, (ls) => {
        const text = ls.join('\n');
        expect(check(text, 'safety/conflict-marker', { markerSize: 7 })).toEqual(check(text, 'safety/conflict-marker'));
      }),
      { numRuns: 300 },
    );
  });

  it('reports every opening marker of the length, and every closing one when no longer runs are in the page (property)', () => {
    fc.assert(
      fc.property(page, fc.integer({ min: 1, max: 9 }), (ls, size) => {
        const text = ls.join('\n');
        const at = (c: string) => ls.flatMap((l, i) => (new RegExp(`^\\${c}{${size}}(?:[ \\t]|$)`).test(l) ? [i + 1] : []));
        const ps = check(text, 'safety/conflict-marker', { markerSize: size });
        const first = new Set(ps.map((p) => p.line));
        expect(at('<').filter((line) => !first.has(line))).toEqual([]);
        const n = size + 1;
        if (ls.some((l) => new RegExp(`^(?:<{${n}}|>{${n}}|={${n}}|\\|{${n}})`).test(l))) return;
        const lineOf = (from: number) => text.slice(0, from).split('\n').length;
        const seen = new Set([...first, ...ps.flatMap((p) => (p.related ?? []).map((r) => lineOf(r.from)))]);
        expect(at('>').filter((line) => !seen.has(line))).toEqual([]);
      }),
      { numRuns: 500 },
    );
  });
});

describe('scanConflicts in a file git reports as conflicted (FR-GIT-03, FR-GIT-07)', () => {
  const lines = (text: string, o?: { conflicted: boolean }, size?: number) =>
    scanConflicts(text, size, o).map((c) => [c.first.text, ...c.others.map((x) => `${x.kind}:${x.line.text}`)]);

  it('counts a `=======` or `|||||||` line without its opening marker as git’s, joined by the next markers in git’s order', () => {
    // Regression: with the opening marker deleted by hand, `=======` made the first version's last line a heading.
    const opening = '# Legacy\n\nFrom Priya.\n=======\nFrom Maria.\n>>>>>>> Stashed changes\n';
    expect(lines(opening, { conflicted: true })).toEqual([['=======', 'end:>>>>>>> Stashed changes']]);
    expect(lines('Base.\n||||||| base\nA.\n=======\nB.\n', { conflicted: true })).toEqual([['||||||| base', 'middle:=======']]);
    // One out of git's order starts the next conflict.
    expect(lines('A.\n=======\nB.\n=======\nC.\n', { conflicted: true })).toEqual([['======='], ['=======']]);
    // A conflict still open takes it as before.
    expect(lines('<<<<<<< HEAD\nA.\n=======\nB.\n', { conflicted: true })).toEqual([['<<<<<<< HEAD', 'middle:=======']]);
  });

  it('leaves Markdown alone in other files and markers of another length or in fenced code in conflicted ones', () => {
    const setext = 'Title\n=======\n\nText.\n';
    expect(lines(setext)).toEqual([]);
    expect(lines(setext, { conflicted: false })).toEqual([]);
    expect(lines('Title\n========\n\n>>>>>>>> eight levels\n', { conflicted: true })).toEqual([]);
    expect(lines('```text\nTitle\n=======\n```\n', { conflicted: true })).toEqual([]);
    // The page's own length: three.
    expect(lines('A.\n=======\n', { conflicted: true }, 3)).toEqual([]);
    expect(lines('A.\n===\nB.\n>>> x\n', { conflicted: true }, 3)).toEqual([['===', 'end:>>> x']]);
  });

  it('finds every conflict it finds without the flag, and more only at marker lines (property)', () => {
    const line = fc.constantFrom('<<<<<<< HEAD', '=======', '||||||| base', '>>>>>>> theirs', 'Text.', '', '```', '========', '# H');
    fc.assert(
      fc.property(fc.array(line, { maxLength: 14 }), (ls) => {
        const text = ls.join('\n');
        const plain = scanConflicts(text);
        const flagged = scanConflicts(text, undefined, { conflicted: true });
        const firsts = new Set(flagged.map((c) => c.first.from));
        const marked = new Set(flagged.flatMap((c) => [c.first.from, ...c.others.map((x) => x.line.from)]));
        // Every conflict with an opening is still found from the same line, and every marker line is still one.
        for (const c of plain.filter((p) => p.first.text.startsWith('<'))) expect(firsts.has(c.first.from)).toBe(true);
        for (const c of plain) for (const l of [c.first, ...c.others.map((x) => x.line)]) expect(marked.has(l.from)).toBe(true);
        for (const c of flagged)
          for (const l of [c.first, ...c.others.map((x) => x.line)]) expect(/^(?:<{7}|={7}|\|{7}|>{7})(?:[ \t]|$)/.test(l.text)).toBe(true);
      }),
      { numRuns: 300 },
    );
  });
});

describe('safety/secret', () => {
  const positives: [string, string][] = [
    ['AKIAIOSFODNN7EXAMPLE', 'an AWS access key'],
    ['ASIAY34FZKBOKMUTVV7A', 'an AWS access key'],
    ['ghp_aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE3fG5', 'a GitHub token'],
    ['gho_16C7e42F292c6912E7710c838347Ae178B4a', 'a GitHub token'],
    ['ghs_1a2b3c4d5e6f7g8h9i0jKLMNOPQRSTUVWXyz', 'a GitHub token'],
    ['github_pat_11ABCDEFG0123456789abc_0123456789abcdefghijABCDEFGHIJ0123456789abcdefghijABCDEFGHI', 'a GitHub token'],
    ['xoxb-123456789012-1234567890123-AbCdEfGhIjKlMnOpQrStUvWx', 'a Slack token'],
    ['sk_live_4eC39HqLyjWDarjtT1zdp7dc', 'a Stripe secret key'],
    ['AIzaSyD-9tSrke72PouQMnMX-a7eZSW0jkFMBWY', 'a Google API key'],
    ['npm_aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE3fG5', 'an npm token'],
    ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U', 'a JSON Web Token'],
  ];

  it.each(positives)('reports %s as %s, masked in the message', (secret, kind) => {
    const text = `Config:\n\n    token = ${secret}\n\nand \`${secret}\`\n`;
    const ps = check(text, 'safety/secret');
    expect(ps).toHaveLength(2);
    expect(covered(text, ps[0]!)).toBe(secret);
    expect(ps[0]!.severity).toBe('error');
    expect(ps[0]!.message).toBe(`Looks like ${kind} (${maskSecret(secret)}). Once committed, it stays in git history.`);
    expect(ps[0]!.message).not.toContain(secret);
    expect(ps[0]!.message).toContain(secret.slice(-4));
  });

  it('offers no "Ignore once" (its key would keep the secret and its surroundings in app data), only rule-level actions', () => {
    const key = `-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun\n-----END RSA PRIVATE KEY-----`;
    const text = `export GITHUB_TOKEN=${positives[2]![0]}\n\n\`\`\`\n${key}\n\`\`\`\n`;
    const ps = check(text, 'safety/secret');
    expect(ps).toHaveLength(2);
    for (const p of ps) expect(p.actions).toEqual(['ignore-rule-page', 'disable-rule']);
  });

  it('reports tokens inside URLs', () => {
    const token = 'ghp_aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE3fG5';
    expect(check(`git clone https://${token}@github.com/acme/x.git\n`, 'safety/secret')).toHaveLength(1);
  });

  it('reports private key blocks with key material, not placeholders', () => {
    const key = `-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun\n-----END RSA PRIVATE KEY-----`;
    const ps = check(`\`\`\`\n${key}\n\`\`\`\n`, 'safety/secret');
    expect(ps.map((p) => p.message)).toEqual(['Looks like a private key. Once committed, it stays in git history.']);
    expect(check('```\n-----BEGIN OPENSSH PRIVATE KEY-----\n...\n-----END OPENSSH PRIVATE KEY-----\n```\n', 'safety/secret')).toEqual([]);
  });

  it('never reports ordinary words, wrong lengths, placeholders or test keys', () => {
    const text = [
      'AKIA is the prefix of AWS keys; AKIAIOSFODNN7EXAMPL is too short, AKIAIOSFODNN7EXAMPLEX too long.',
      'AKIAXXXXXXXXXXXXXXXX is a placeholder. ghp_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx too.',
      'ghp_short, gho_ alone, github_pat_ alone, xoxb-token, xoxb-12345, sk_test_4eC39HqLyjWDarjtT1zdp7dc, sk_live_short.',
      'AIza alone, AIzaShort, npm_install, eyJhbGciOiJIUzI1NiJ9 alone, eyJnotjson.eyJabcdefghij.abcdefghijkl, eyes.eyJ.x.',
      'Words: Akia, ghost_writer, skeleton_live_x, npm_config_cache, a.b.c, jwt, token, password, secret.',
    ].join('\n');
    expect(check(text, 'safety/secret').map((p) => covered(text, p))).toEqual([]);
  });

  it('masks values keeping only the prefix and the last four characters', () => {
    expect(maskSecret('ghp_aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE3fG5')).toBe('ghp_…3fG5');
    expect(maskSecret('AKIAIOSFODNN7EXAMPLE')).toBe('AKIA…MPLE');
    expect(maskSecret('sk_live_4eC39HqLyjWDarjtT1zdp7dc')).toBe('sk_live_…p7dc');
    expect(maskSecret('xoxb-123456789012-1234567890123-AbCdEf')).toBe('xoxb-…CdEf');
  });
});
