import fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { scanConflicts } from '@gitedit/checks';
import { toRelPath } from '@gitedit/platform';
import { createPageRenderer, defaultClassifyLink } from '@gitedit/render';
import { readSelectionIn, shownText, sourceRangeOf } from '../src/screens/page/read/readSelection';

/**
 * A Read mode selection as a range of the page's Markdown (FR-AI-21, FR-AI-44): the chat and "Add to chat" treat Read
 * like Edit. The rendered blocks carry their source offsets (`data-src-from` / `data-src-to`).
 */

const TEXT = ['# Deploy', '', 'This guide walks through **shipping** a release.', '', '- Tag the release from `main`.', '- Watch the job.', ''].join('\n');
const at = (s: string) => TEXT.indexOf(s);

function render(): HTMLElement {
  const article = document.createElement('article');
  article.className = 'ge-read__article';
  const block = (tag: string, from: number, to: number, html: string) => `<${tag} data-src-from="${from}" data-src-to="${to}">${html}</${tag}>`;
  const p = at('This guide');
  const li1 = at('- Tag');
  const li2 = at('- Watch');
  article.innerHTML = [
    block('h1', 0, 8, 'Deploy'),
    block('p', p, p + 'This guide walks through **shipping** a release.'.length, 'This guide walks through <strong>shipping</strong> a release.'),
    `<ul data-src-from="${li1}" data-src-to="${TEXT.length - 1}">`,
    block('li', li1, li1 + '- Tag the release from `main`.'.length, 'Tag the release from <code>main</code>.'),
    block('li', li2, li2 + '- Watch the job.'.length, 'Watch the job.'),
    '</ul>',
    '<div class="ge-code"><div class="ge-code__header"><span>bash</span><button>Copy</button></div><pre>git push</pre></div>',
  ].join('');
  document.body.append(article);
  return article;
}

function textIn(el: Element, needle: string): { node: Text; offset: number } {
  const walker = document.createTreeWalker(el, 4);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const i = (n as Text).data.indexOf(needle);
    if (i >= 0) return { node: n as Text, offset: i };
  }
  throw new Error(`no ${needle}`);
}

function select(article: Element, start: string, end: string): Range {
  const a = textIn(article, start);
  const b = textIn(article, end);
  const range = document.createRange();
  range.setStart(a.node, a.offset);
  range.setEnd(b.node, b.offset + end.length);
  const sel = document.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
  return range;
}

/** An article of one paragraph rendered from `page` (its Markdown block starts at `md` and shows `html`). */
function paragraph(page: string, md: string, html: string): HTMLElement {
  const article = document.createElement('article');
  article.className = 'ge-read__article';
  const from = page.indexOf(md);
  article.innerHTML = `<p data-src-from="${from}" data-src-to="${from + md.length}">${html}</p>`;
  document.body.append(article);
  return article;
}

/** A range over the article's text from `from` to `to` (offsets into its text content). */
function selectShown(article: Element, from: number, to: number): Range {
  const range = document.createRange();
  let seen = 0;
  const walker = document.createTreeWalker(article, 4);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    const len = (n as Text).data.length;
    if (from >= seen && from <= seen + len) range.setStart(n, from - seen);
    if (to >= seen && to <= seen + len) {
      range.setEnd(n, to - seen);
      break;
    }
    seen += len;
  }
  return range;
}

afterEach(() => {
  vi.restoreAllMocks();
  document.getSelection()?.removeAllRanges();
  document.body.innerHTML = '';
});

describe('Read mode selection → Markdown range (FR-AI-44)', () => {
  it('narrows a selection inside a paragraph to the selected words', () => {
    const article = render();
    const r = sourceRangeOf(select(article, 'guide walks', 'through'), TEXT)!;
    expect(TEXT.slice(r.from, r.to)).toBe('guide walks through');
  });

  it('keeps the Markdown syntax of a selection across formatting', () => {
    const article = render();
    const r = sourceRangeOf(select(article, 'walks through', 'release.'), TEXT)!;
    expect(TEXT.slice(r.from, r.to)).toBe('walks through **shipping** a release.');
  });

  it('spans blocks: from the first selected words to the last', () => {
    const article = render();
    const r = sourceRangeOf(select(article, 'Tag the', 'Watch the'), TEXT)!;
    expect(TEXT.slice(r.from, r.to)).toBe('Tag the release from `main`.\n- Watch the');
  });

  it('a triple-clicked paragraph ends at its own text, not at the start of the next block', () => {
    const article = render();
    const p = article.querySelector('p')!;
    const range = document.createRange();
    // Chromium's triple-click: from the paragraph's start to offset 0 of the next block.
    range.setStart(p, 0);
    range.setEnd(article.querySelector('li')!.firstChild!, 0);
    const r = sourceRangeOf(range, TEXT)!;
    expect(TEXT.slice(r.from, r.to)).toBe('This guide walks through **shipping** a release.');
    // In front of a diagram, Chromium ends it inside the diagram's toolbar, after its "100%" readout (seen live).
    const list = article.querySelector('ul')!;
    list.insertAdjacentHTML(
      'afterbegin',
      '<div class="ge-mermaid__toolbar" role="toolbar"><button>-</button><span>100%</span><span class="ge-mermaid__divider" aria-hidden="true"></span></div>',
    );
    range.setEnd(list.querySelector('.ge-mermaid__divider')!, 0);
    const d = sourceRangeOf(range, TEXT)!;
    expect(TEXT.slice(d.from, d.to)).toBe('This guide walks through **shipping** a release.');
  });

  it('gives up outside the rendered blocks', () => {
    const article = render();
    expect(sourceRangeOf(select(article, 'git', 'push'), TEXT)).toBeNull();
  });

  it('reports the shown text without the app’s labels and buttons, one line per block', () => {
    const article = render();
    const range = select(article, 'Watch', 'git push');
    expect(shownText(range)).toBe('Watch the job.\ngit push');
    expect(readSelectionIn(article)?.shown).toBe('Watch the job.\ngit push');
  });

  describe('words that occur more than once in a block: the selected occurrence, not the first or last', () => {
    /** The `nth` (0-based) occurrence of `needle` in the article's text, selected. */
    function selectNth(article: Element, needle: string, nth: number): Range {
      const shown = article.textContent ?? '';
      let pos = -1;
      for (let i = 0; i <= nth; i++) pos = shown.indexOf(needle, pos + 1);
      if (pos < 0) throw new Error(`no ${needle} #${nth}`);
      return selectShown(article, pos, pos + needle.length);
    }

    const nthIn = (text: string, needle: string, nth: number) => {
      let pos = -1;
      for (let i = 0; i <= nth; i++) pos = text.indexOf(needle, pos + 1);
      return pos;
    };

    it('a phrase repeated on two lines of a paragraph maps to the line it was selected on', () => {
      const md = 'Read the deploy guide first.\nThen ask a reviewer to read the deploy guide too.';
      const page = `# T\n\n${md}\n`;
      for (const nth of [0, 1]) {
        document.body.innerHTML = '';
        const article = paragraph(page, md, md);
        const r = sourceRangeOf(selectNth(article, 'the deploy guide', nth), page)!;
        expect(r).toEqual({ from: nthIn(page, 'the deploy guide', nth), to: nthIn(page, 'the deploy guide', nth) + 'the deploy guide'.length });
      }
    });

    it('a repeated word maps to the occurrence that was selected', () => {
      const md = 'Run the build, then the tests, then the deploy.';
      const page = `${md}\n`;
      for (const [needle, nth] of [
        ['then', 1],
        ['then', 0],
        ['the', 1],
        ['the', 2],
        ['the', 4],
      ] as const) {
        document.body.innerHTML = '';
        const article = paragraph(page, md, md);
        const r = sourceRangeOf(selectNth(article, needle, nth), page)!;
        expect({ needle, nth, from: r.from, to: r.to }).toEqual({ needle, nth, from: nthIn(page, needle, nth), to: nthIn(page, needle, nth) + needle.length });
      }
    });

    it('a selection that starts in a link or after formatting does not snap to the same word earlier in the block', () => {
      const md = 'See the shipping guide. Before **shipping** a release, see [the guide](g.md) again.';
      const page = `${md}\n`;
      const article = paragraph(page, md, 'See the shipping guide. Before <strong>shipping</strong> a release, see <a href="g.md">the guide</a> again.');
      const shown = article.textContent!;
      const r = sourceRangeOf(selectShown(article, shown.indexOf('shipping a release'), shown.length), page)!;
      expect(page.slice(r.from, r.to)).toBe('shipping** a release, see [the guide](g.md) again.');

      document.body.innerHTML = '';
      const md2 = 'See [shipping](ship.md) for shipping rules and see the shipping checklist.';
      const page2 = `${md2}\n`;
      const linked = paragraph(page2, md2, 'See <a href="ship.md">shipping</a> for shipping rules and see the shipping checklist.');
      const plain = sourceRangeOf(selectNth(linked, 'shipping', 1), page2)!;
      expect(plain).toEqual({ from: nthIn(page2, 'shipping', 1), to: nthIn(page2, 'shipping', 1) + 'shipping'.length });
      const last = sourceRangeOf(selectNth(linked, 'shipping', 2), page2)!;
      expect(last).toEqual({ from: nthIn(page2, 'shipping', 2), to: nthIn(page2, 'shipping', 2) + 'shipping'.length });
    });

    it('any selection in a plain paragraph maps to exactly the selected Markdown (property)', () => {
      const word = fc.constantFrom('the', 'then', 'deploy', 'guide', 'a', 'test', 'tests', 'release');
      fc.assert(
        fc.property(fc.array(fc.tuple(word, fc.constantFrom(' ', ' ', '\n')), { minLength: 1, maxLength: 24 }), fc.nat(), fc.nat(), (parts, a, b) => {
          document.body.innerHTML = '';
          const md = parts
            .map(([w, s]) => w + s)
            .join('')
            .trimEnd();
          // A heading without letters, so `paragraph` finds `md` (a single word too) where it is.
          const page = `# 1\n\n${md}\n`;
          const article = paragraph(page, md, md);
          let from = Math.min(a, b) % md.length;
          let to = from + 1 + (Math.max(a, b) % (md.length - from));
          while (/\s/.test(md[from]!)) from++;
          while (to > from && /\s/.test(md[to - 1]!)) to--;
          fc.pre(to > from);
          const r = sourceRangeOf(selectShown(article, from, to), page);
          const base = page.indexOf(md);
          expect(r).toEqual({ from: base + from, to: base + to });
        }),
        { numRuns: 300 },
      );
    });
  });

  describe('a short word next to formatting: just that word, not the rest of its block', () => {
    it('a word of one to three letters right after or before bold, a link or code', () => {
      // [Markdown block, its HTML, the shown text around the word, the Markdown around it, the word]
      for (const [md, html, shownAround, mdAround, word] of [
        [
          'Call the **REST** API now,\nthen read the rest of the guide.',
          'Call the <strong>REST</strong> API now,\nthen read the rest of the guide.',
          ' API now',
          '** API now',
          'API',
        ],
        [
          'Click **Save** or **Cancel** to close the dialog.',
          'Click <strong>Save</strong> or <strong>Cancel</strong> to close the dialog.',
          ' or ',
          '** or **',
          'or',
        ],
        ['Write the **draft** a day early.', 'Write the <strong>draft</strong> a day early.', ' a day', '** a day', 'a'],
        ['Please read it **now**, then\nask a reviewer.', 'Please read it <strong>now</strong>, then\nask a reviewer.', 'read it ', 'read it **', 'it'],
        ['Run `npm` now and later.', 'Run <code>npm</code> now and later.', ' now and', '` now and', 'now'],
        ['Run a `npm` build.', 'Run a <code>npm</code> build.', 'Run a ', 'Run a `', 'a'],
        ['Open [the settings](settings.md) to set it up.', 'Open <a href="settings.md">the settings</a> to set it up.', ' to set', ') to set', 'to'],
        ['Use the [CLI](cli.md) or the app.', 'Use the <a href="cli.md">CLI</a> or the app.', ' or the', ') or the', 'or'],
        ['See it [here](here.md) first.', 'See it <a href="here.md">here</a> first.', 'See it ', 'See it [', 'it'],
      ] as const) {
        document.body.innerHTML = '';
        const page = `# Deploy\n\n${md}\n`;
        const around = textIn(paragraph(page, md, html), shownAround);
        const range = document.createRange();
        range.setStart(around.node, around.offset + shownAround.indexOf(word));
        range.setEnd(around.node, around.offset + shownAround.indexOf(word) + word.length);
        const from = page.indexOf(mdAround) + mdAround.indexOf(word);
        expect({ md, word, r: sourceRangeOf(range, page) }).toEqual({ md, word, r: { from, to: from + word.length } });
      }
    });

    it('any selection whose ends are in plain words maps to exactly the selected Markdown (property)', () => {
      const word = fc.constantFrom('a', 'it', 'or', 'to', 'the', 'then', 'now', 'API', 'test', 'release');
      // [Markdown, HTML] of a word; the link destination has no letters, so it does not repeat a shown word.
      const formats: Record<'plain' | 'bold' | 'em' | 'code' | 'link', (w: string) => readonly [md: string, html: string]> = {
        plain: (w) => [w, w],
        bold: (w) => [`**${w}**`, `<strong>${w}</strong>`],
        em: (w) => [`_${w}_`, `<em>${w}</em>`],
        code: (w) => [`\`${w}\``, `<code>${w}</code>`],
        link: (w) => [`[${w}](/9)`, `<a href="/9">${w}</a>`],
      };
      const format = fc.constantFrom<keyof typeof formats>('plain', 'plain', 'plain', 'bold', 'em', 'code', 'link');
      fc.assert(
        fc.property(fc.array(fc.tuple(word, format, fc.constantFrom(' ', ' ', '\n')), { minLength: 1, maxLength: 16 }), fc.nat(), fc.nat(), (parts, a, b) => {
          document.body.innerHTML = '';
          let md = '';
          let html = '';
          // For every shown character: its offset in `md`, and whether it is in a word shown as it is written.
          const mdAt: number[] = [];
          const plain: boolean[] = [];
          parts.forEach(([w, f, space], i) => {
            const [m, h] = formats[f](w);
            for (let c = 0; c < w.length; c++) {
              mdAt.push(md.length + m.indexOf(w) + c);
              plain.push(f === 'plain');
            }
            md += m;
            html += h;
            if (i === parts.length - 1) return;
            mdAt.push(md.length);
            plain.push(false);
            md += space;
            html += space;
          });
          let from = Math.min(a, b) % mdAt.length;
          let to = from + 1 + (Math.max(a, b) % (mdAt.length - from));
          while (from < to && !plain[from]) from++;
          while (to > from && !plain[to - 1]) to--;
          fc.pre(to > from);
          const page = `# 1\n\n${md}\n`;
          const r = sourceRangeOf(selectShown(paragraph(page, md, html), from, to), page);
          const base = page.indexOf(md);
          expect(r).toEqual({ from: base + mdAt[from]!, to: base + mdAt[to - 1]! + 1 });
        }),
        { numRuns: 400 },
      );
    });
  });

  describe('a selection in a long highlighted code block: what is selected is read, not every node of the block', () => {
    /**
     * A page with one code block of `lines` lines, highlighted as Shiki renders it in Read: the block's header (language
     * and Copy button), then a span per token in a span per line, with the line breaks between the lines right in `code`.
     */
    function codePage(lines: number): { page: string; article: HTMLElement } {
      const tokens = (i: number) => ['  const', ` value${i}`, ' =', ' compute', '(input[', `${i}`, '], { retries: ', `${i % 7}`, ' }); ', `// step ${i}`];
      const rows = Array.from({ length: lines }, (_, i) => tokens(i));
      const page = `# Code\n\n\`\`\`ts\n${rows.map((t) => t.join('')).join('\n')}\n\`\`\`\n\nAfter the code.\n`;
      const from = page.indexOf('```ts');
      const to = page.indexOf('```\n\nAfter') + 3;
      const code = rows.map((t) => `<span class="line">${t.map((s) => `<span style="color:var(--ge-ink)">${s}</span>`).join('')}</span>`).join('\n');
      const header =
        '<div class="ge-code__header"><span class="ge-code__lang">ts</span><button type="button" class="ge-code__copy" aria-label="Copy code"><svg aria-hidden="true"><path d="M5 15V5"/></svg><span class="ge-code__copy-label">Copy</span></button></div>';
      const article = document.createElement('article');
      article.className = 'ge-read__article';
      article.innerHTML = `<div class="ge-block" data-src-from="${from}" data-src-to="${to}"><div class="ge-code" data-lang="ts" data-src-from="${from}" data-src-to="${to}">${header}<pre class="shiki"><code>${code}</code></pre></div></div>`;
      document.body.append(article);
      return { page, article };
    }

    /** Counts the checks of single nodes (`intersectsNode`, `closest`, `matches`); past `budget` of them, they throw. */
    function countChecks(budget: number): () => number {
      let checks = 0;
      const tick = () => {
        if (++checks > budget) throw new Error(`more than ${budget} checks of single nodes`);
      };
      const { intersectsNode } = Range.prototype;
      vi.spyOn(Range.prototype, 'intersectsNode').mockImplementation(function (this: Range, node: Node) {
        tick();
        return intersectsNode.call(this, node);
      });
      const { closest, matches } = Element.prototype;
      vi.spyOn(Element.prototype, 'closest').mockImplementation(function (this: Element, selectors: string) {
        tick();
        return closest.call(this, selectors);
      });
      vi.spyOn(Element.prototype, 'matches').mockImplementation(function (this: Element, selectors: string) {
        tick();
        return matches.call(this, selectors);
      });
      return () => checks;
    }

    /**
     * The Markdown ranges of a double-clicked token on the middle line and of a drag from it over the next line, and how
     * many checks of single nodes finding them took (at most 200).
     */
    function selectInMiddle(lines: number): { checks: number; ranges: (string | null)[]; expected: string[] } {
      document.body.innerHTML = '';
      const { page, article } = codePage(lines);
      const mid = Math.floor(lines / 2);
      // Double-clicked: `valueN` of ` valueN`.
      const value = textIn(article, ` value${mid}`).node;
      const word = document.createRange();
      word.setStart(value, 1);
      word.setEnd(value, value.data.length);
      // Dragged: from `compute` (of ` compute`, two tokens on) to the end of the next line.
      const compute = value.parentElement!.nextElementSibling!.nextElementSibling!.firstChild!;
      const step = textIn(article, `// step ${mid + 1}`).node;
      const drag = document.createRange();
      drag.setStart(compute, 1);
      drag.setEnd(step, step.data.length);
      const checks = countChecks(200);
      const ranges = [word, drag].map((r) => {
        const got = sourceRangeOf(r, page);
        return got && page.slice(got.from, got.to);
      });
      vi.restoreAllMocks();
      const dragged = page.slice(page.indexOf(`compute(input[${mid}]`), page.indexOf(`// step ${mid + 1}\n`) + `// step ${mid + 1}`.length);
      return { checks: checks(), ranges, expected: [`value${mid}`, dragged] };
    }

    it('maps a word and a drag on the middle line of a 2,000-line block without checking the nodes of the whole block', () => {
      const small = selectInMiddle(20);
      expect(small.ranges).toEqual(small.expected);
      const big = selectInMiddle(2000);
      expect(big.ranges).toEqual(big.expected);
      // 2,000 lines of 10 tokens each: only the nodes at the selection's ends are checked, as many as in a short block.
      expect(big.checks).toBeLessThanOrEqual(small.checks);
      expect(big.checks).toBeLessThan(60);
    });
  });

  it('ignores a selection outside the article and an empty one', () => {
    const article = render();
    const outside = document.createElement('p');
    outside.textContent = 'Elsewhere';
    document.body.append(outside);
    const range = document.createRange();
    range.selectNodeContents(outside);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    expect(readSelectionIn(article)).toBeNull();
    document.getSelection()!.removeAllRanges();
    expect(readSelectionIn(article)).toBeNull();
  });

  describe('formulas: their shown text is page text, and a formula is placed whole', () => {
    const MATH = ['# Physics', '', 'The energy is $E=mc^2$ here, and $x$ there.', '', '$$', 'x_1^2+1', '$$', ''].join('\n');

    /** The page as Read shows it: the real pipeline's blocks (KaTeX HTML and MathML) in their block wrappers. */
    async function renderMath(text = MATH): Promise<HTMLElement> {
      const renderer = createPageRenderer({ hooks: { classifyLink: defaultClassifyLink, assetUrl: (p) => p }, code: null });
      const result = await renderer.render({ path: toRelPath('physics.md'), text, rev: null, theme: 'light' });
      const article = document.createElement('article');
      article.className = 'ge-read__article';
      article.innerHTML = result.blocks.map((b) => `<div class="ge-block" data-src-from="${b.from}" data-src-to="${b.to}">${b.html}</div>`).join('');
      document.body.append(article);
      return article;
    }

    /** The first and last shown (KaTeX HTML) text nodes of the `nth` formula. */
    function formulaText(article: Element, nth: number): { first: Text; last: Text } {
      const formula = article.querySelectorAll('.ge-math')[nth]!.querySelector('.katex-html')!;
      const texts: Text[] = [];
      const walker = document.createTreeWalker(formula, 4);
      for (let n = walker.nextNode(); n; n = walker.nextNode()) if ((n as Text).data.trim()) texts.push(n as Text);
      return { first: texts[0]!, last: texts.at(-1)! };
    }

    function selectRange(start: Node, startOffset: number, end: Node, endOffset: number): Range {
      const range = document.createRange();
      range.setStart(start, startOffset);
      range.setEnd(end, endOffset);
      const sel = document.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
      return range;
    }

    it('a selection that ends or starts in a formula keeps the formula', async () => {
      const article = await renderMath();
      const f = formulaText(article, 0);
      const into = sourceRangeOf(selectRange(textIn(article, 'The').node, 0, f.last, f.last.data.length), MATH)!;
      expect(MATH.slice(into.from, into.to)).toBe('The energy is $E=mc^2$');
      expect(readSelectionIn(article)?.shown).toMatch(/^The energy is E=mc/);
      const here = textIn(article, 'here');
      const out = sourceRangeOf(selectRange(f.first, 0, here.node, here.offset + 'here'.length), MATH)!;
      expect(MATH.slice(out.from, out.to)).toBe('$E=mc^2$ here');
    });

    it('a formula on its own can be added: its whole source, the right one of several', async () => {
      const article = await renderMath();
      for (const [nth, source, shown] of [
        [0, '$E=mc^2$', 'E=mc2'],
        [1, '$x$', 'x'],
        // KaTeX lays out a sub- and superscript with a zero-width space: not part of the shown text.
        [2, '$$\nx_1^2+1\n$$', 'x12+1'],
      ] as const) {
        const formula = article.querySelectorAll('.ge-math')[nth]!;
        const f = formulaText(article, nth);
        // Dragged over the formula (the selection holds the whole formula element), or from its first to its last character.
        for (const selectFormula of [
          () => selectRange(formula, 0, formula, formula.childNodes.length),
          () => selectRange(f.first, 0, f.last, f.last.data.length),
        ]) {
          const range = selectFormula();
          expect({ nth, shown: readSelectionIn(article)?.shown }).toEqual({ nth, shown });
          const r = sourceRangeOf(range, MATH)!;
          expect(MATH.slice(r.from, r.to)).toBe(source);
        }
        // A part of a formula is the whole formula in the Markdown.
        const part = sourceRangeOf(selectRange(f.first, 0, f.first, f.first.data.length), MATH)!;
        expect(MATH.slice(part.from, part.to)).toBe(source);
      }
    });

    it('a display formula is a line of its own in the shown text, not run into the next block', async () => {
      const page = '# Physics\n\n$$\nE=mc^2\n$$\n\nThe energy follows.\n';
      const article = await renderMath(page);
      const energy = textIn(article, 'The energy');
      // From the formula (dragged from its left) into the paragraph after it.
      const range = selectRange(article.querySelector('.ge-math--display')!, 0, energy.node, energy.offset + 'The energy'.length);
      expect(readSelectionIn(article)?.shown).toBe('E=mc2\nThe energy');
      const r = sourceRangeOf(range, page)!;
      expect(page.slice(r.from, r.to)).toBe('$$\nE=mc^2\n$$\n\nThe energy');

      // Through a formula: the paragraph before it, the formula, the paragraph after it, one line each.
      const page2 = 'Before it:\n\n$$\nx^2\n$$\n\nthe x and x.\n';
      document.body.innerHTML = '';
      const article2 = await renderMath(page2);
      const before = textIn(article2, 'it:');
      const after = textIn(article2, 'the x');
      selectRange(before.node, before.offset, after.node, after.offset + 'the x'.length);
      expect(readSelectionIn(article2)?.shown).toBe('it:\nx2\nthe x');
    });

    it('a MathJax formula (F26: KaTeX rejects it) shows its MathML text, without the TeX, and is placed whole', async () => {
      const page = 'Boxed $\\bbox[2px]{y}$ here.\n';
      const article = await renderMath(page);
      const formula = article.querySelector('.ge-math')!;
      expect(formula.querySelector('.ge-mathjax svg')).not.toBeNull();
      const here = textIn(article, 'here');
      const range = selectRange(formula, 0, here.node, here.offset + 'here'.length);
      expect(readSelectionIn(article)?.shown).toBe('y here');
      const r = sourceRangeOf(range, page)!;
      expect(page.slice(r.from, r.to)).toBe('$\\bbox[2px]{y}$ here');
    });

    it('a short word right after or before an inline formula: just that word', async () => {
      for (const [page, shownAround, mdAround, word] of [
        ['The energy $E$ is low.\n', ' is low', '$ is low', 'is'],
        ['Set x to $y$ now.\n', 'Set x to ', 'Set x to $', 'to'],
        ['Add $1$ a day.\n', ' a day', '$ a day', 'a'],
      ] as const) {
        document.body.innerHTML = '';
        const around = textIn(await renderMath(page), shownAround);
        const start = around.offset + shownAround.indexOf(word);
        const r = sourceRangeOf(selectRange(around.node, start, around.node, start + word.length), page);
        const from = page.indexOf(mdAround) + mdAround.indexOf(word);
        expect({ page, word, r }).toEqual({ page, word, r: { from, to: from + word.length } });
      }
    });
  });

  // FR-GIT-03, FR-GIT-07: a page with git's conflict markers shows each region as its lines (render's `conflicts.ts`),
  // with a note of the app's own above them.
  describe("the lines between git's markers: each line is its own Markdown, the note is not page text", () => {
    const PAGE = [
      '# Rollback',
      '',
      'Before the conflict.',
      '<<<<<<< HEAD',
      'Push the previous tag again with `git push`.',
      '=======',
      'Redeploy the previous tag from the release dashboard.',
      '>>>>>>> main',
      '',
      'After the conflict.',
      '',
    ].join('\n');

    async function renderConflict(): Promise<HTMLElement> {
      const renderer = createPageRenderer({
        hooks: { classifyLink: defaultClassifyLink, assetUrl: (p) => p },
        code: null,
        conflicts: (text, size) => scanConflicts(text, size),
      });
      const result = await renderer.render({ path: toRelPath('rollback.md'), text: PAGE, rev: null, theme: 'light' });
      expect(result.blocks.map((b) => b.kind)).toEqual(['heading', 'paragraph', 'conflict', 'paragraph']);
      const article = document.createElement('article');
      article.className = 'ge-read__article';
      article.innerHTML = result.blocks.map((b) => `<div class="ge-block" data-src-from="${b.from}" data-src-to="${b.to}">${b.html}</div>`).join('');
      document.body.append(article);
      return article;
    }

    it('maps words in a version to exactly those characters, also across the marker lines', async () => {
      const article = await renderConflict();
      const inLine = sourceRangeOf(select(article, 'previous tag again', 'previous tag again'), PAGE)!;
      expect(PAGE.slice(inLine.from, inLine.to)).toBe('previous tag again');
      // Backticks are shown as they are in the file: the Markdown is the shown text.
      const code = sourceRangeOf(select(article, '`git push`', '`git push`'), PAGE)!;
      expect(PAGE.slice(code.from, code.to)).toBe('`git push`');
      const across = sourceRangeOf(select(article, 'with `git', 'Redeploy the'), PAGE)!;
      expect(PAGE.slice(across.from, across.to)).toBe('with `git push`.\n=======\nRedeploy the');
      expect(readSelectionIn(article)?.shown).toBe('with `git push`.\n=======\nRedeploy the');
      // From the paragraph above into the region.
      const into = sourceRangeOf(select(article, 'the conflict.', 'HEAD'), PAGE)!;
      expect(PAGE.slice(into.from, into.to)).toBe('the conflict.\n<<<<<<< HEAD');
    });

    it('leaves the note out of the shown text, and a selection in it takes the whole region', async () => {
      const article = await renderConflict();
      const range = select(article, 'Before the', 'Push the previous');
      const shown = readSelectionIn(article)!.shown;
      expect(shown).not.toContain('Mark resolved');
      expect(shown).toBe('Before the conflict.\n<<<<<<< HEAD\nPush the previous');
      expect(PAGE.slice(sourceRangeOf(range, PAGE)!.from, sourceRangeOf(range, PAGE)!.to)).toBe(shown);
      const note = sourceRangeOf(select(article, 'Both versions', 'Both versions'), PAGE)!;
      expect(PAGE.slice(note.from, note.to)).toBe(PAGE.slice(PAGE.indexOf('<<<<<<<'), PAGE.indexOf('>>>>>>> main') + '>>>>>>> main'.length));
    });
  });
});
