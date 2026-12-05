import { describe, expect, it } from 'vitest';
import type { Element } from 'hast';
import { CONFLICT_LABELS, CONFLICT_NOTES, conflictHtml, regionOfText, type ConflictFinder, type ConflictMarkers, type RenderResult } from '../src/index';
import { allElements, parseHtml, renderer, textOf, walkElements } from './helpers';

/**
 * git's conflict markers in Read mode and the Source split preview (FR-GIT-03, FR-GIT-07): each region between them
 * shows as its lines, framed as the two versions, and the rest of the page renders as before. The app passes the
 * checks' `scanConflicts`; these tests use a plain finder of seven-character markers (`test/real/markdown-worker.test.ts`
 * in the app runs the real one).
 */

/** git's markers of seven characters, in order: `<<<<<<<`, `|||||||`, `=======`, `>>>>>>>`; a lone `>>>>>>>` too. */
const sevenMarkers: ConflictFinder = (text) => {
  const out: ConflictMarkers[] = [];
  let open: { first: ConflictMarkers['first']; others: ConflictMarkers['others'][number][] } | null = null;
  let from = 0;
  for (const t of text.split('\n')) {
    const line = { from, to: from + t.length, text: t };
    from += t.length + 1;
    if (/^<{7}(?:[ \t]|$)/.test(t)) {
      if (open) out.push(open);
      open = { first: line, others: [] };
    } else if (open && /^={7}[ \t]*$/.test(t)) open.others.push({ line, kind: 'middle' });
    else if (open && /^\|{7}(?:[ \t]|$)/.test(t)) open.others.push({ line, kind: 'base' });
    else if (/^>{7}(?:[ \t]|$)/.test(t)) {
      if (open) {
        open.others.push({ line, kind: 'end' });
        out.push(open);
        open = null;
      } else out.push({ first: line, others: [] });
    }
  }
  if (open) out.push(open);
  return out;
};

const r = () => renderer({ code: null, conflicts: sevenMarkers });
const render = (text: string, o: { rev?: string | null; sourceOffsets?: boolean } = {}) =>
  r().render({ path: 'docs/guides/rollback.md', text, rev: o.rev ?? null, theme: 'light', ...(o.sourceOffsets === false ? { sourceOffsets: false } : {}) });

const CONFLICT = [
  '<<<<<<< HEAD',
  'Push the previous tag again with `git push`.',
  '=======',
  'Redeploy the previous tag from the dashboard.',
  '>>>>>>> main',
].join('\n');
const PAGE = ['# Roll back', '', '## Redeploy', '', CONFLICT, '', '## After the rollback', '', 'Write a summary.', ''].join('\n');

function conflictOf(res: RenderResult): Element {
  const block = res.blocks.find((b) => b.kind === 'conflict');
  expect(block).toBeDefined();
  const root = parseHtml(block!.html).children.find((c): c is Element => c.type === 'element')!;
  expect(root.properties['className']).toContain('ge-conflict');
  return root;
}

/** The lines of a region as the page shows them: `[class, text, from, to]`. */
function linesOf(root: Element): [string, string, number, number][] {
  const out: [string, string, number, number][] = [];
  walkElements(root, (el) => {
    const cls = el.properties['className'] as string[] | undefined;
    const kind = cls?.find((c) => c === 'ge-conflict__marker' || c === 'ge-conflict__line');
    if (kind) out.push([kind.slice('ge-conflict__'.length), textOf(el), Number(el.properties['dataSrcFrom']), Number(el.properties['dataSrcTo'])]);
  });
  return out;
}

/** The framed versions of a region: their accessible name and text. */
function versionsOf(root: Element): [unknown, string][] {
  const out: [unknown, string][] = [];
  walkElements(root, (el) => {
    if ((el.properties['className'] as string[] | undefined)?.includes('ge-conflict__version')) out.push([el.properties['ariaLabel'], textOf(el)]);
  });
  return out;
}

describe('git conflict markers in a rendered page (FR-GIT-03, FR-GIT-07)', () => {
  it('without a finder the markers render as Markdown, like on GitHub (the line above `=======` is a heading)', async () => {
    const res = await renderer({ code: null }).render({ path: 'docs/a.md', text: PAGE, rev: null, theme: 'light' });
    expect(res.blocks.some((b) => b.kind === 'conflict')).toBe(false);
    expect(res.blocks.map((b) => b.html).join('')).toMatch(/<h1[^>]*>.*Push the previous tag/s);
  });

  it('shows the region between the markers as its lines, in order, each with its own source offsets', async () => {
    const res = await render(PAGE);
    expect(res.blocks.map((b) => b.kind)).toEqual(['heading', 'heading', 'conflict', 'heading', 'paragraph']);
    // No heading, paragraph or quote made up by the markers.
    expect(res.outline.map((o) => o.text)).toEqual(['Roll back', 'Redeploy', 'After the rollback']);
    const root = conflictOf(res);
    const from = PAGE.indexOf('<<<<<<<');
    expect([Number(root.properties['dataSrcFrom']), Number(root.properties['dataSrcTo'])]).toEqual([from, from + CONFLICT.length]);
    const lines = CONFLICT.split('\n');
    let at = from;
    const expected = lines.map((t, i) => {
      const line: [string, string, number, number] = [i === 0 || i === 2 || i === 4 ? 'marker' : 'line', t, at, at + t.length];
      at += t.length + 1;
      return line;
    });
    expect(linesOf(root)).toEqual(expected);
    // The versions are framed and named; the note says what the lines are and how to choose.
    expect(versionsOf(root)).toEqual([
      [CONFLICT_LABELS.first, lines[1]],
      [CONFLICT_LABELS.middle, lines[3]],
    ]);
    expect(textOf(root)).toContain(CONFLICT_NOTES.page.versions);
    expect(CONFLICT_NOTES.page.versions).toMatch(/Markdown source.*Mark resolved in Changes/);
    expect(root.properties['role']).toBe('group');
    expect(root.properties['ariaLabel']).toBe(CONFLICT_LABELS.versions);
  });

  it('renders the rest of the page as it renders without the region', async () => {
    const before = ['Intro with **bold** and [a link](x.md).', '', '- one', '- two'].join('\n');
    const after = ['- three', '', '| a | b |', '| - | - |', '| 1 | 2 |', '', 'Last paragraph.'].join('\n');
    const withConflict = await render(`${before}\n${CONFLICT}\n${after}\n`, { sourceOffsets: false });
    const without = await render(`${before}\n\n${after}\n`, { sourceOffsets: false });
    const html = (res: RenderResult) => res.blocks.filter((b) => b.kind !== 'conflict').map((b) => b.html);
    // The list before the region ends there (the list after it starts again), whether or not a blank line separates them.
    const [intro, listA, listB, table, last] = html(withConflict);
    expect(html(withConflict)).toHaveLength(5);
    expect(intro).toBe(html(without)[0]);
    expect(listA).toContain('one');
    expect(listA).not.toContain('three');
    expect(listB).toContain('three');
    expect(table).toBe(html(without).at(-2));
    expect(last).toBe(html(without).at(-1));
    expect(withConflict.blocks.map((b) => b.kind)).toEqual(['paragraph', 'list', 'conflict', 'list', 'table', 'paragraph']);
  });

  it('a line right above `<<<<<<<` stays its own paragraph, not part of the region or a heading', async () => {
    const res = await render(`Text right above.\n${CONFLICT}\nText right below.\n`);
    expect(res.blocks.map((b) => b.kind)).toEqual(['paragraph', 'conflict', 'paragraph']);
    expect(res.blocks[0]!.html).toContain('Text right above.');
    expect(res.blocks[0]!.html).not.toContain('&#x3C;');
    expect(res.blocks[2]!.html).toContain('Text right below.');
  });

  it('a fenced code block the versions close ends at the region, and the page after it is not code', async () => {
    const text = ['```js', 'build()', '<<<<<<< HEAD', 'ship()', '```', '=======', 'deploy()', '```', '>>>>>>> main', '', 'After the code.', ''].join('\n');
    const res = await render(text);
    expect(res.blocks.map((b) => b.kind)).toEqual(['code', 'conflict', 'paragraph']);
    expect(textOf(parseHtml(res.blocks[0]!.html))).toContain('build()');
    expect(textOf(parseHtml(res.blocks[0]!.html))).not.toContain('ship()');
    expect(res.blocks[2]!.html).toContain('After the code.');
    expect(linesOf(conflictOf(res)).map(([, t]) => t)).toEqual(text.split('\n').slice(2, 9));
  });

  it('raw HTML left open before the region (`<details>`) does not take the region in', async () => {
    const text = ['<details>', '<summary>More</summary>', '', 'Inside.', '', CONFLICT, '', '</details>', '', 'After.', ''].join('\n');
    const res = await render(text);
    // The `<details>` unit ends before the region (its paragraph inside), and the closing tag stands after it.
    expect(res.blocks.map((b) => b.kind)).toEqual(['html', 'conflict', 'html', 'paragraph']);
    const [details, conflict] = res.blocks;
    expect(details!.to).toBeLessThan(conflict!.from);
    expect(details!.html).toContain('Inside.');
    expect(res.blocks.at(-1)!.html).toContain('After.');
  });

  it('a raw HTML comment the versions close ends at the region', async () => {
    const text = ['<!-- a note', '<<<<<<< HEAD', 'mine -->', '=======', 'theirs -->', '>>>>>>> main', '', 'Shown.', ''].join('\n');
    const res = await render(text);
    expect(res.blocks.map((b) => b.kind)).toEqual(['html', 'conflict', 'paragraph']);
    expect(res.blocks[2]!.html).toContain('Shown.');
  });

  it('a marker example in a fenced code block renders as code', async () => {
    const text = ['## What a conflict looks like', '', '```text', CONFLICT, '```', ''].join('\n');
    const res = await render(text);
    expect(res.blocks.map((b) => b.kind)).toEqual(['heading', 'code']);
    expect(textOf(parseHtml(res.blocks[1]!.html))).toContain('<<<<<<< HEAD');
  });

  it('leaves markers in the front matter to the properties row', async () => {
    const text = ['---', '<<<<<<< HEAD', 'title: A', '=======', 'title: B', '>>>>>>> main', '---', '', 'Body.', ''].join('\n');
    const res = await render(text);
    expect(res.blocks.map((b) => b.kind)).toEqual(['paragraph']);
  });

  it('three parts (diff3), an empty version, and lines left over from the markers', async () => {
    const diff3 = ['<<<<<<< HEAD', 'Ours.', '||||||| base', 'Base.', '=======', '>>>>>>> main'].join('\n');
    const root = conflictOf(await render(`${diff3}\n`));
    expect(versionsOf(root)).toEqual([
      [CONFLICT_LABELS.first, 'Ours.'],
      [CONFLICT_LABELS.base, 'Base.'],
      [CONFLICT_LABELS.middle, CONFLICT_LABELS.empty],
    ]);
    // The empty version's text is the app's, not a line of the page.
    expect(linesOf(root).map(([k, t]) => `${k}:${t}`)).toEqual([
      'marker:<<<<<<< HEAD',
      'line:Ours.',
      'marker:||||||| base',
      'line:Base.',
      'marker:=======',
      'marker:>>>>>>> main',
    ]);

    // A `>>>>>>>` line left after keeping one version by hand: one line, and the note says to delete it.
    const lone = await render('Kept text.\n>>>>>>> Stashed changes\n\nMore.\n');
    expect(lone.blocks.map((b) => b.kind)).toEqual(['paragraph', 'conflict', 'paragraph']);
    const left = conflictOf(lone);
    expect(linesOf(left).map(([k, t]) => `${k}:${t}`)).toEqual(['marker:>>>>>>> Stashed changes']);
    expect(textOf(left)).toContain(CONFLICT_NOTES.page.leftover);
    expect(left.properties['ariaLabel']).toBe(CONFLICT_LABELS.leftover);
  });

  it('is text only: the lines of the page never become markup', async () => {
    const text = ['<<<<<<< HEAD', '<script>alert(1)</script>', '=======', '<img src=x onerror=alert(1)> **bold**', '>>>>>>> main', ''].join('\n');
    const res = await render(text);
    const html = res.blocks.map((b) => b.html).join('');
    const tags = new Set(allElements(html).map((e) => e.tagName));
    expect(tags.has('script') || tags.has('img') || tags.has('strong')).toBe(false);
    expect(linesOf(conflictOf(res)).map(([, t]) => t)).toEqual(text.split('\n').slice(0, 5));
    expect(res.blocks[0]!.rawHtml).toBeUndefined();
  });

  it('follows the request: no offsets without `sourceOffsets`, a read-only note for an old version', async () => {
    const plain = await render(PAGE, { sourceOffsets: false });
    expect(plain.blocks.find((b) => b.kind === 'conflict')!.html).not.toContain('data-src-');
    const old = await render(PAGE, { rev: 'a'.repeat(40) });
    expect(textOf(conflictOf(old))).toContain(CONFLICT_NOTES.old.versions);
    expect(textOf(conflictOf(old))).not.toContain('Mark resolved');
  });

  it('keeps a region cached and keyed by its content while the page changes around it', async () => {
    const pr = r();
    const first = await pr.render({ path: 'docs/a.md', text: PAGE, rev: null, theme: 'light' });
    const key = first.blocks.find((b) => b.kind === 'conflict')!.key;
    const edited = `# Roll back\n\nA new paragraph above.\n${PAGE.slice('# Roll back'.length)}`;
    const second = await pr.render({ path: 'docs/a.md', text: edited, rev: null, theme: 'light' });
    const moved = second.blocks.find((b) => b.kind === 'conflict')!;
    expect(moved.key).toBe(key);
    expect(pr.stats.rendered).not.toContain(key);
    expect(moved.html).toContain(`data-src-from="${edited.indexOf('<<<<<<<')}"`);
  });
});

describe('git conflict markers in a file git reports as conflicted (FR-GIT-03, FR-GIT-07)', () => {
  /** `sevenMarkers`, and in a conflicted file a `=======` without its opening marker starts a region (as the checks' finder). */
  const asked: (boolean | undefined)[] = [];
  const finder: ConflictFinder = (text, markerSize, conflicted) => {
    asked.push(conflicted);
    const found = sevenMarkers(text, markerSize);
    if (!conflicted) return found;
    const out = [...found];
    let from = 0;
    let headless: { first: ConflictMarkers['first']; others: ConflictMarkers['others'][number][] } | null = null;
    for (const t of text.split('\n')) {
      const line = { from, to: from + t.length, text: t };
      from += t.length + 1;
      const inFound = found.some((c) => c.first.from <= line.from && line.from <= Math.max(...c.others.map((o) => o.line.from), c.first.from));
      if (/^={7}[ \t]*$/.test(t) && !inFound && !headless) headless = { first: line, others: [] };
      else if (headless && /^>{7}(?:[ \t]|$)/.test(t)) {
        headless.others.push({ line, kind: 'end' });
        const i = out.findIndex((c) => c.first.from === line.from);
        if (i >= 0) out.splice(i, 1);
        out.push(headless);
        headless = null;
      }
    }
    if (headless) out.push(headless);
    return out;
  };
  const renderPage = (text: string, conflicted?: boolean) =>
    renderer({ code: null, conflicts: finder }).render({
      path: 'docs/a.md',
      text,
      rev: null,
      theme: 'light',
      ...(conflicted === undefined ? {} : { conflicted }),
    });
  const opening = 'From Priya.\n=======\nFrom Maria.\n>>>>>>> Stashed changes';

  it('shows marker lines left without their opening as leftover lines, none of their text hidden', async () => {
    // Regression: with the opening marker deleted by hand, `=======` made "From Priya." a heading again.
    const res = await renderPage(`# Legacy\n\n${opening}\n\nAfter.\n`, true);
    expect(asked.at(-1)).toBe(true);
    expect(res.blocks.map((b) => b.kind)).toEqual(['heading', 'paragraph', 'conflict', 'paragraph']);
    expect(res.outline.map((o) => o.text)).toEqual(['Legacy']);
    const root = conflictOf(res);
    expect(textOf(root)).toContain(CONFLICT_NOTES.page.leftover);
    expect(root.properties['ariaLabel']).toBe(CONFLICT_LABELS.leftover);
    expect(linesOf(root).map(([k, t]) => [k, t])).toEqual([
      ['marker', '======='],
      ['line', 'From Maria.'],
      ['marker', '>>>>>>> Stashed changes'],
    ]);
    expect(versionsOf(root)).toEqual([[CONFLICT_LABELS.middle, 'From Maria.']]);
  });

  it('renders the same lines as Markdown in a file that is not conflicted: a setext heading, a nested quote', async () => {
    const plain = await renderPage('Title\n=======\n\n>>>>>>>> eight levels deep\n', false);
    expect(asked.at(-1)).toBe(false);
    expect(plain.blocks.map((b) => b.kind)).toEqual(['heading', 'blockquote']);
    expect((await renderPage('Title\n=======\n')).blocks.map((b) => b.kind)).toEqual(['heading']);
    // In a conflicted file a quote nested deeper than the marker length stays a quote too.
    expect((await renderPage('Text.\n\n>>>>>>>> eight levels deep\n', true)).blocks.map((b) => b.kind)).toEqual(['paragraph', 'blockquote']);
  });

  it('reads a region back from its own text (Edit keeps only the text): the same markup as the page shows', async () => {
    const page = `# Legacy\n\n${CONFLICT}\n`;
    const block = (await renderPage(page)).blocks.find((b) => b.kind === 'conflict')!;
    const region = regionOfText(CONFLICT);
    expect(region.markers.others.map((o) => o.kind)).toEqual(['middle', 'end']);
    const inPage = { ...region, from: block.from, to: block.to, markers: shifted(region.markers, block.from) };
    expect(conflictHtml(CONFLICT, region, { note: 'page', offsets: 'none' })).toBe(conflictHtml(page, inPage, { note: 'page', offsets: 'none' }));
    // Runs of another length in it are its text; a headless region and a lone closing line read back as they are.
    expect(regionOfText('<<<<<<< HEAD\nTitle\n========\n=======\nB\n>>>>>>> x').markers.others.map((o) => o.line.text)).toEqual(['=======', '>>>>>>> x']);
    expect(regionOfText(opening.slice('From Priya.\n'.length)).markers.others.map((o) => o.kind)).toEqual(['end']);
    expect(regionOfText('>>>>>>> theirs').markers.others).toEqual([]);
  });
});

function shifted(m: ConflictMarkers, by: number): ConflictMarkers {
  const l = (x: ConflictMarkers['first']) => ({ ...x, from: x.from + by, to: x.to + by });
  return { first: l(m.first), others: m.others.map((o) => ({ ...o, line: l(o.line) })) };
}
