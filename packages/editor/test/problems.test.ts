import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_REPO_STYLE, assertProjectionInSync, createCanonicalDocument } from '@gitedit/md-bridge';
import { DEFAULT_ENCODING } from '@gitedit/text';
import { createEditor, type EditorController, type EditorEvent, type EditorMode, type EditorProblem } from '../src/index';
import type { Controller } from '../src/internal/controller';
import { problemsKey } from '../src/internal/problem-decorations';
import { EditorView as CMView } from '@codemirror/view';
import { ProblemStore } from '../src/internal/problems';
import { caretAt, installLayoutStubs, open, press, testHost, type, type Opened } from './helpers';

/**
 * Problems in the editor (FR-CHECK-03, 06, 07, 08): decorations in both modes, mapping through edits, removal of
 * edited problems, fixes (bytes, one undo step), reveal, F8 order, the card and its events, native spellcheck.
 */

let e: Opened | null = null;
afterEach(() => {
  e?.destroy();
  e = null;
  vi.useRealTimers();
});

const MD = [
  '# Deploy to production',
  '',
  'Every tag runs through the same pipline. See the [hotfix process](../guides/hotfix.md) for Github.',
  '',
  'Logs are kept for the the release.',
  '',
  '```js',
  'const token = "ghp_secret";',
  '```',
  '',
].join('\n');

/** `[from, to)` of `sub` inside the first `needle`. */
function at(needle: string, sub = needle, text = MD): { from: number; to: number } {
  const n = text.indexOf(needle);
  if (n < 0) throw new Error(`not found: ${needle}`);
  const from = text.indexOf(sub, n);
  return { from, to: from + sub.length };
}

function problems(text = MD): EditorProblem[] {
  const spell = at('pipline', 'pipline', text);
  const link = at('../guides/hotfix.md', '../guides/hotfix.md', text);
  const bracket = at('[hotfix', '[', text);
  const close = at('](../guides', '](../guides/hotfix.md)', text);
  const term = at('Github', 'Github', text);
  const rep = at('the the', ' the', text);
  rep.from = text.indexOf('the the', 0) + 3;
  rep.to = rep.from + 4;
  const secret = at('ghp_secret', 'ghp_secret', text);
  return [
    {
      id: 'spell',
      ...spell,
      severity: 'warning',
      rule: 'spelling/misspelled',
      message: 'Possible misspelling: “pipline” (English)',
      fixes: [
        { label: 'pipeline', edits: [{ ...spell, insert: 'pipeline' }] },
        { label: 'piping', edits: [{ ...spell, insert: 'piping' }] },
      ],
      actions: [
        { id: 'add-word-project', label: 'Add to project dictionary' },
        { id: 'ignore-once', label: 'Ignore once' },
      ],
    },
    {
      id: 'link',
      ...link,
      severity: 'error',
      rule: 'link/broken-internal',
      message: 'This link points to guides/hotfix.md, which doesn’t exist.',
      fixes: [
        { label: 'Change to guides/hotfix-process.md', edits: [{ ...link, insert: '../guides/hotfix-process.md' }] },
        {
          label: 'Remove link',
          edits: [
            { ...bracket, insert: '' },
            { ...close, insert: '' },
          ],
        },
      ],
      actions: [{ id: 'ignore-once', label: 'Ignore once' }],
    },
    {
      id: 'term',
      ...term,
      severity: 'warning',
      rule: 'terms/glossary',
      message: 'Write “GitHub”, as set in the project glossary.',
      fixes: [{ label: 'Change to GitHub', edits: [{ ...term, insert: 'GitHub' }] }],
      actions: [],
    },
    {
      id: 'repeat',
      ...rep,
      severity: 'warning',
      rule: 'spelling/repeated-word',
      message: 'Repeated word: “the the”',
      fixes: [{ label: 'Remove the second “the”', edits: [{ ...rep, insert: '' }] }],
      actions: [],
    },
    { id: 'secret', ...secret, severity: 'error', rule: 'safety/secret', message: 'This looks like a GitHub token.', fixes: [], actions: [] },
    {
      id: 'title',
      ...at('Deploy to production', 'Deploy to production', text),
      severity: 'info',
      rule: 'leftovers/todo',
      message: 'Info about the title.',
      fixes: [],
      actions: [],
    },
  ];
}

function events(o: Opened): EditorEvent[] {
  const out: EditorEvent[] = [];
  o.editor.events.subscribe((ev) => out.push(ev));
  return out;
}

/** The WYSIWYG text shown for problem `id` (all of its fragments). */
function shownText(o: Opened, id: string): string {
  return Array.from(o.view.dom.querySelectorAll(`[data-problem="${id}"]`))
    .map((el) => el.textContent ?? '')
    .join('');
}

function sourceText(o: Opened, id: string): string {
  return Array.from(o.ctl.cmView!.contentDOM.querySelectorAll(`[data-problem="${id}"]`))
    .map((el) => el.textContent ?? '')
    .join('');
}

function cmType(o: Opened, pos: number, text: string): void {
  const v = o.ctl.cmView!;
  v.dispatch({ changes: { from: pos, insert: text }, selection: { anchor: pos + text.length }, userEvent: 'input.type' });
}

function card(o: Opened): HTMLElement {
  return o.parent.querySelector('.ge-ed-problemcard') as HTMLElement;
}

describe('problem decorations', () => {
  it('underlines problems in WYSIWYG with severity classes; syntax-only ranges show on the visible text; code at its spot', () => {
    e = open(MD);
    e.editor.problems.set(problems());
    expect(e.editor.problems.state.get()).toEqual({ count: 6, activeId: null });
    expect(shownText(e, 'spell')).toBe('pipline');
    expect(e.view.dom.querySelector('[data-problem="spell"]')!.className).toBe('ge-ed-problem ge-ed-problem--warning');
    // The destination of a broken link shows on the link text.
    expect(shownText(e, 'link')).toBe('hotfix process');
    expect(e.view.dom.querySelector('[data-problem="link"]')!.closest('a')).not.toBeNull();
    expect(e.view.dom.querySelector('[data-problem="link"]')!.classList.contains('ge-ed-problem--error')).toBe(true);
    expect(shownText(e, 'term')).toBe('Github');
    expect(shownText(e, 'repeat')).toBe(' the');
    expect(e.view.dom.querySelector('[data-problem="title"]')!.className).toContain('ge-ed-problem--info');
    // A problem inside a code block is underlined at its spot in the block's nested editor (F34).
    expect(shownText(e, 'secret')).toBe('ghp_secret');
    const mark = e.view.dom.querySelector('[data-problem="secret"]') as HTMLElement;
    expect(mark.closest('.cm-content')).not.toBeNull();
    expect(mark.className).toBe('ge-ed-problem ge-ed-problem--error');
    expect(e.view.dom.querySelector('.ge-ed-problem-block')).toBeNull();
  });

  it('underlines the exact ranges in Source mode', () => {
    e = open(MD, { mode: 'source' });
    e.editor.problems.set(problems());
    expect(sourceText(e, 'spell')).toBe('pipline');
    expect(sourceText(e, 'link')).toBe('../guides/hotfix.md');
    expect(sourceText(e, 'secret')).toBe('ghp_secret');
    const el = e.ctl.cmView!.contentDOM.querySelector('[data-problem="secret"]')!;
    expect(el.className).toContain('ge-ed-problem--error');
  });

  it('keeps unchanged problems when the same list is set again, and patches changed ones', () => {
    e = open(MD);
    e.editor.problems.set(problems());
    const set1 = problemsKey.getState(e.view.state)!.set;
    e.editor.problems.set(problems());
    expect(problemsKey.getState(e.view.state)!.set).toBe(set1);
    const next = problems().filter((p) => p.id !== 'term');
    next.push({ ...next[0]!, id: 'spell2', severity: 'error' });
    e.editor.problems.set(next);
    expect(shownText(e, 'term')).toBe('');
    expect(e.view.dom.querySelectorAll('[data-problem="spell"], [data-problem="spell2"]').length).toBe(2);
    expect(e.editor.problems.state.get().count).toBe(6);
  });

  it('drops invalid problems: duplicate ids, empty or inverted ranges are normalized, unknown severities', () => {
    e = open(MD);
    const [p] = problems();
    e.editor.problems.set([
      p!,
      { ...p!, message: 'duplicate' },
      { ...p!, id: 'empty', from: 5, to: 5 },
      { ...p!, id: 'inverted', from: p!.to, to: p!.from },
      { ...p!, id: 'outside', from: MD.length + 5, to: MD.length + 9 },
      { ...p!, id: 'bad', severity: 'fatal' as never },
      { ...p!, id: 'nan', from: Number.NaN },
    ]);
    expect(e.editor.problems.state.get().count).toBe(2);
    expect(shownText(e, 'inverted')).toBe('pipline');
  });

  it('keeps overlapping problems apart (each has its own wrapper)', () => {
    e = open(MD);
    const [p] = problems();
    e.editor.problems.set([p!, { ...p!, id: 'wide', from: p!.from - 5, to: p!.to, severity: 'info' }]);
    expect(shownText(e, 'spell')).toBe('pipline');
    expect(shownText(e, 'wide')).toBe('same pipline');
  });
});

describe('mapping and removal through edits', () => {
  it('maps problems through typing before them (WYSIWYG) and keeps them', () => {
    e = open(MD);
    const ev = events(e);
    e.editor.problems.set(problems());
    caretAt(e.view, 'Every', { before: true });
    type(e.view, 'Now ');
    expect(e.doc.text).toContain('Now Every tag');
    expect(shownText(e, 'spell')).toBe('pipline');
    expect(shownText(e, 'link')).toBe('hotfix process');
    expect(e.editor.problems.state.get().count).toBe(6);
    expect(ev.some((x) => x.type === 'problems-changed')).toBe(false);
    // The mapped offsets are right: the fix still applies at the new place.
    expect(e.editor.problems.applyFix('spell', 0)).toBe(true);
    expect(e.doc.text).toContain('Now Every tag runs through the same pipeline.');
  });

  it('removes a problem whose range is edited, reports it once, and leaves the others', () => {
    e = open(MD);
    const ev = events(e);
    e.editor.problems.set(problems());
    caretAt(e.view, 'pipl');
    type(e.view, 'e');
    expect(e.doc.text).toContain('same pipleine.');
    expect(shownText(e, 'spell')).toBe('');
    expect(e.editor.problems.state.get().count).toBe(5);
    type(e.view, 'x');
    const changed = ev.filter((x) => x.type === 'problems-changed');
    expect(changed).toEqual([{ type: 'problems-changed', ids: ['spell'] }]);
    // The change event comes first.
    expect(ev.findIndex((x) => x.type === 'change')).toBeLessThan(ev.findIndex((x) => x.type === 'problems-changed'));
    expect(shownText(e, 'link')).toBe('hotfix process');
    // Typing right after a problem touches it too.
    caretAt(e.view, 'Github');
    type(e.view, 's');
    expect(ev.filter((x) => x.type === 'problems-changed').at(-1)).toEqual({ type: 'problems-changed', ids: ['term'] });
    // Undo brings removed problems back at their places (B8), one undo step at a time.
    e.editor.exec({ type: 'undo' });
    expect(e.editor.problems.state.get().count).toBe(5);
    expect(shownText(e, 'term')).toBe('Github');
    expect(shownText(e, 'spell')).toBe('');
    expect(shownText(e, 'link')).toBe('hotfix process');
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe(MD);
    expect(e.editor.problems.state.get().count).toBe(6);
    expect(shownText(e, 'spell')).toBe('pipline');
    // Restored problems are not reported as changed, and a redo removes them again.
    expect(ev.filter((x) => x.type === 'problems-changed')).toHaveLength(2);
    e.editor.exec({ type: 'redo' });
    expect(shownText(e, 'spell')).toBe('');
    expect(e.editor.problems.state.get().count).toBe(5);
    // The restored problem's fix still applies at its place.
    e.editor.exec({ type: 'undo' });
    expect(e.editor.problems.applyFix('spell', 0)).toBe(true);
    expect(e.doc.text).toBe(MD.replace('pipline', 'pipeline'));
  });

  it('maps and removes in Source mode, and keeps decorations right through undo and redo', () => {
    e = open(MD, { mode: 'source' });
    const ev = events(e);
    e.editor.problems.set(problems());
    cmType(e, 0, 'Intro\n\n');
    expect(sourceText(e, 'spell')).toBe('pipline');
    const spellAt = e.doc.text.indexOf('pipline');
    cmType(e, spellAt + 3, 'X');
    expect(sourceText(e, 'spell')).toBe('');
    expect(ev.filter((x) => x.type === 'problems-changed')).toEqual([{ type: 'problems-changed', ids: ['spell'] }]);
    e.editor.exec({ type: 'undo' });
    // The undo brought the edited problem back (B8).
    expect(sourceText(e, 'spell')).toBe('pipline');
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe(MD);
    expect(sourceText(e, 'spell')).toBe('pipline');
    expect(sourceText(e, 'link')).toBe('../guides/hotfix.md');
    expect(sourceText(e, 'term')).toBe('Github');
    e.editor.exec({ type: 'redo' });
    expect(sourceText(e, 'term')).toBe('Github');
  });

  it('rebuilds WYSIWYG decorations after undo, redo and text-side changes (bridge transactions)', () => {
    e = open(MD);
    e.editor.problems.set(problems());
    caretAt(e.view, 'Logs are kept');
    type(e.view, ' still');
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe(MD);
    expect(shownText(e, 'spell')).toBe('pipline');
    expect(shownText(e, 'link')).toBe('hotfix process');
    expect(shownText(e, 'repeat')).toBe(' the');
    // An app edit elsewhere (a reload hunk) re-projects; the decorations follow the canonical offsets.
    e.doc.apply([{ from: 0, to: 0, insert: 'Intro paragraph.\n\n' }], { userEvent: 'input.paste' });
    expect(shownText(e, 'spell')).toBe('pipline');
    expect(shownText(e, 'term')).toBe('Github');
    expect(shownText(e, 'secret')).toBe('ghp_secret');
    assertProjectionInSync(e.doc.text, e.doc.projection);
  });

  it('decorates a corrective projection (adopted in the middle of a WYSIWYG dispatch) at the mapped offsets', () => {
    const text = '### Heading here\n\nText with a pipline in it.\n';
    e = open(text);
    const ev = events(e);
    const spell = at('pipline', 'pipline', text);
    e.editor.problems.set([
      {
        id: 'spell',
        ...spell,
        severity: 'warning',
        rule: 'r',
        message: 'm',
        fixes: [{ label: 'pipeline', edits: [{ ...spell, insert: 'pipeline' }] }],
        actions: [],
      },
    ]);
    // A hard break in a level 3 heading has no Markdown encoding: the printer corrects the projection.
    caretAt(e.view, 'Heading');
    const br = e.view.state.schema.nodes['hard_break']!.create();
    e.view.dispatch(e.view.state.tr.replaceSelectionWith(br));
    expect(e.doc.text).not.toBe(text);
    expect(ev.some((x) => x.type === 'correction')).toBe(true);
    expect(shownText(e, 'spell')).toBe('pipline');
    expect(e.editor.problems.applyFix('spell', 0)).toBe(true);
    expect(e.doc.text).toContain('Text with a pipeline in it.');
    assertProjectionInSync(e.doc.text, e.doc.projection);
  });

  it('underlines and reveals the right text after Enter right before a space (the new paragraph keeps the space)', () => {
    // Regression: the projection keeps ` long continued here` while the bytes say `long continued here`; the
    // underline covered " continue" and reveal selected it, while a fix edited "continued".
    const text = 'Para quite long continued here\n';
    e = open(text);
    const spell = at('continued', 'continued', text);
    e.editor.problems.set([
      { id: 'sp', ...spell, severity: 'warning', rule: 'r', message: 'm', fixes: [{ label: 'CONT', edits: [{ ...spell, insert: 'CONT' }] }], actions: [] },
    ]);
    caretAt(e.view, 'quite');
    expect(press(e.view, 'Enter')).toBe(true);
    expect(e.doc.text).toBe('Para quite\n\nlong continued here\n');
    expect(shownText(e, 'sp')).toBe('continued');
    expect(e.editor.problems.reveal('sp')).toBe(true);
    const sel = e.view.state.selection;
    expect(e.view.state.doc.textBetween(sel.from, sel.to)).toBe('continued');
    e.editor.setMode('source');
    expect(sourceText(e, 'sp')).toBe('continued');
    e.editor.setMode('wysiwyg');
    expect(shownText(e, 'sp')).toBe('continued');
    // Typing before the problem in the same paragraph keeps the underline on the word.
    caretAt(e.view, 'long', { before: true });
    type(e.view, 'so ');
    expect(e.doc.text).toBe('Para quite\n\nso long continued here\n');
    expect(shownText(e, 'sp')).toBe('continued');
    expect(e.editor.problems.applyFix('sp', 0)).toBe(true);
    expect(e.doc.text).toBe('Para quite\n\nso long CONT here\n');
    assertProjectionInSync(e.doc.text, e.doc.projection);
  });

  it('keeps problems across mode switches and set() in the hidden mode', () => {
    e = open(MD);
    e.editor.problems.set(problems());
    e.editor.setMode('source');
    expect(sourceText(e, 'spell')).toBe('pipline');
    // Edited in Source: the hidden WYSIWYG view rebuilds when shown.
    const spellAt = e.doc.text.indexOf('pipline');
    cmType(e, spellAt, 'the ');
    e.editor.problems.set(problems(e.doc.text).filter((p) => p.id !== 'secret'));
    e.editor.setMode('wysiwyg');
    expect(shownText(e, 'spell')).toBe('pipline');
    expect(shownText(e, 'link')).toBe('hotfix process');
    expect(e.view.dom.querySelector('[data-problem="secret"]')).toBeNull();
    e.editor.problems.set(problems(e.doc.text));
    e.editor.setMode('source');
    expect(sourceText(e, 'secret')).toBe('ghp_secret');
    e.editor.setMode('wysiwyg');
    expect(e.view.dom.querySelector('[data-problem="secret"]')).not.toBeNull();
  });
});

describe('problems inside code, Mermaid and math blocks (F34)', () => {
  const CODE = [
    '# Code',
    '',
    '```js',
    'const token = "ghp_secret";',
    'let x = 1;',
    '```',
    '',
    '```mermaid',
    'graph TD',
    '  A --> Bx',
    '```',
    '',
    '$$',
    'x^2 + yy',
    '$$',
    '',
  ].join('\n');
  const codeProblems = (text = CODE): EditorProblem[] => {
    const p = (id: string, needle: string, sub: string, severity: EditorProblem['severity'] = 'warning'): EditorProblem => ({
      id,
      ...at(needle, sub, text),
      severity,
      rule: `r/${id}`,
      message: id,
      fixes: [],
      actions: [],
    });
    const fenced = at('```js', '```js\nconst token = "ghp_secret";\nlet x = 1;\n```', text);
    return [
      p('secret', 'ghp_secret', 'ghp_secret', 'error'),
      p('mermaid', 'A --> Bx', 'Bx'),
      p('math', 'x^2 + yy', 'yy', 'info'),
      { id: 'fence', ...fenced, severity: 'warning', rule: 'r/fence', message: 'fence', fixes: [], actions: [] },
    ];
  };
  const nested = (o: Opened, id: string) => o.view.dom.querySelector(`.cm-content [data-problem="${id}"]`) as HTMLElement | null;
  const cmOf = (o: Opened, id: string): CMView => CMView.findFromDOM(nested(o, id)!.closest('.cm-editor') as HTMLElement)!;

  it('underlines each at its spot in the nested editor; a problem over the fences outlines the block', () => {
    e = open(CODE);
    e.editor.problems.set(codeProblems());
    expect(nested(e, 'secret')?.textContent).toBe('ghp_secret');
    expect(nested(e, 'secret')!.className).toBe('ge-ed-problem ge-ed-problem--error');
    expect(nested(e, 'mermaid')?.textContent).toBe('Bx');
    expect(nested(e, 'math')?.textContent).toBe('yy');
    expect(nested(e, 'math')!.className).toBe('ge-ed-problem ge-ed-problem--info');
    const block = e.view.dom.querySelector('.ge-ed-problem-block[data-problem="fence"]') as HTMLElement;
    expect(block.classList.contains('ge-ed-code')).toBe(true);
    expect(nested(e, 'fence')).toBeNull();
    // Unchanged problems keep their marks; a removed one goes.
    const mark = nested(e, 'secret');
    e.editor.problems.set(codeProblems().filter((p) => p.id !== 'mermaid'));
    expect(nested(e, 'secret')).toBe(mark);
    expect(nested(e, 'mermaid')).toBeNull();
  });

  it('typing in the block moves the underline; typing into it removes it and undo brings it back (B8)', () => {
    e = open(CODE);
    const ev = events(e);
    e.editor.problems.set(codeProblems());
    const cm = cmOf(e, 'secret');
    cm.focus();
    Object.defineProperty(cm, 'hasFocus', { configurable: true, get: () => true });
    cm.dispatch({ changes: { from: 0, insert: '// key\n' }, selection: { anchor: 7 }, userEvent: 'input.type' });
    expect(e.doc.text).toContain('```js\n// key\nconst token');
    expect(nested(e, 'secret')?.textContent).toBe('ghp_secret');
    const inside = cm.state.doc.toString().indexOf('secret');
    cm.dispatch({ changes: { from: inside, insert: 'X' }, selection: { anchor: inside + 1 }, userEvent: 'input.type' });
    expect(nested(e, 'secret')).toBeNull();
    expect(ev.filter((x) => x.type === 'problems-changed').flatMap((x) => (x.type === 'problems-changed' ? x.ids : []))).toContain('secret');
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toContain('"ghp_secret"');
    expect(nested(e, 'secret')?.textContent).toBe('ghp_secret');
  });

  it('an undo inside a focused code block keeps its selection when it brings a problem back (no update forwarded)', () => {
    const run = (withProblems: boolean) => {
      const o = open(CODE);
      try {
        if (withProblems) o.editor.problems.set(codeProblems());
        const pos = o.doc.projection.doc.content.size;
        expect(pos).toBeGreaterThan(0);
        const dom = o.view.dom.querySelector('.ge-ed-code .cm-editor') as HTMLElement;
        const cm = CMView.findFromDOM(dom)!;
        cm.focus();
        Object.defineProperty(cm, 'hasFocus', { configurable: true, get: () => true });
        const from = cm.state.doc.toString().indexOf('"ghp');
        cm.dispatch({ selection: { anchor: from, head: from + 12 } });
        cm.dispatch({ changes: { from, to: from + 12 }, selection: { anchor: from }, userEvent: 'delete' });
        o.editor.exec({ type: 'undo' });
        return { text: o.doc.text, selection: o.doc.selection, shown: o.view.dom.querySelector('.cm-content [data-problem="secret"]')?.textContent ?? null };
      } finally {
        o.destroy();
      }
    };
    const plain = run(false);
    const marked = run(true);
    expect(marked.text).toBe(CODE);
    expect(marked.selection).toEqual(plain.selection);
    expect(marked.shown).toBe('ghp_secret');
  });

  it('reveal highlights the active problem in the nested editor; Source mode underlines the same range', () => {
    e = open(CODE);
    e.editor.problems.set(codeProblems());
    expect(e.editor.problems.reveal('mermaid')).toBe(true);
    expect(e.view.dom.querySelector('.cm-content .ge-ed-problem-active')?.textContent).toBe('Bx');
    expect(e.view.dom.querySelector('.cm-content .ge-ed-problem-active')!.className).toContain('ge-ed-problem-active--warning');
    e.editor.setMode('source');
    expect(sourceText(e, 'mermaid')).toBe('Bx');
    expect(sourceText(e, 'secret')).toBe('ghp_secret');
  });
});

describe('fixes', () => {
  it('applies a fix byte for byte as one undo step, keeps the projection in sync and reports nothing as edited', () => {
    e = open(MD);
    const ev = events(e);
    e.editor.problems.set(problems());
    expect(e.editor.problems.applyFix('link', 0)).toBe(true);
    expect(e.doc.text).toBe(MD.replace('../guides/hotfix.md', '../guides/hotfix-process.md'));
    assertProjectionInSync(e.doc.text, e.doc.projection);
    expect(e.editor.problems.state.get().count).toBe(5);
    expect(shownText(e, 'link')).toBe('');
    expect(shownText(e, 'spell')).toBe('pipline');
    expect(ev.some((x) => x.type === 'problems-changed')).toBe(false);
    expect(ev.some((x) => x.type === 'problem-fix')).toBe(false);
    // Undoing the fix brings the problem back (B8); redoing it removes it again.
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe(MD);
    expect(e.editor.problems.state.get().count).toBe(6);
    expect(shownText(e, 'link')).toBe('hotfix process');
    e.editor.exec({ type: 'redo' });
    expect(e.doc.text).toBe(MD.replace('../guides/hotfix.md', '../guides/hotfix-process.md'));
    expect(shownText(e, 'link')).toBe('');
    expect(e.editor.problems.state.get().count).toBe(5);
    // The redo is an edit of the problem's text like any other.
    expect(ev.filter((x) => x.type === 'problems-changed')).toEqual([{ type: 'problems-changed', ids: ['link'] }]);
  });

  it('applies multi-edit fixes (remove a link, keep its text) and fixes that remove text', () => {
    e = open(MD);
    e.editor.problems.set(problems());
    expect(e.editor.problems.applyFix('link', 1)).toBe(true);
    expect(e.doc.text).toContain('See the hotfix process for Github.');
    expect(e.editor.problems.applyFix('repeat', 0)).toBe(true);
    expect(e.doc.text).toContain('Logs are kept for the release.');
    assertProjectionInSync(e.doc.text, e.doc.projection);
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toContain('Logs are kept for the the release.');
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe(MD);
  });

  it('reports other problems a fix touched, but not the fixed one', () => {
    e = open(MD);
    const ev = events(e);
    const list = problems();
    // A fix that rewrites the whole sentence touches the spelling and the link problems too.
    const sentence = at('Every tag', 'Every tag runs through the same pipline. See the [hotfix process](../guides/hotfix.md) for Github.');
    list.push({
      id: 'sentence',
      ...sentence,
      severity: 'info',
      rule: 'x',
      message: 'Long sentence.',
      fixes: [{ label: 'Shorten', edits: [{ ...sentence, insert: 'Short.' }] }],
      actions: [],
    });
    e.editor.problems.set(list);
    expect(e.editor.problems.applyFix('sentence', 0)).toBe(true);
    const changed = ev.filter((x) => x.type === 'problems-changed');
    expect(changed).toHaveLength(1);
    expect([...(changed[0] as { readonly ids: readonly string[] }).ids].sort()).toEqual(['link', 'spell', 'term']);
  });

  it('refuses stale, unknown and read-only fixes', () => {
    e = open(MD);
    e.editor.problems.set(problems());
    expect(e.editor.problems.applyFix('nope', 0)).toBe(false);
    expect(e.editor.problems.applyFix('spell', 7)).toBe(false);
    // An edit at one of the fix's own edits (the opening bracket of "Remove link") makes that fix stale; the problem stays.
    const bracket = e.doc.text.indexOf('[hotfix');
    e.doc.apply([{ from: bracket, to: bracket, insert: 'the ' }], { userEvent: 'input.type' });
    expect(e.editor.problems.state.get().count).toBe(6);
    expect(e.editor.problems.applyFix('link', 1)).toBe(false);
    expect(e.editor.problems.applyFix('link', 0)).toBe(true);
    expect(e.doc.text).toContain('the [hotfix process](../guides/hotfix-process.md)');
    e.editor.setReadOnly(true);
    const before = e.doc.text;
    expect(e.editor.problems.applyFix('term', 0)).toBe(false);
    expect(e.doc.text).toBe(before);
  });

  it('works in Source mode and puts the caret after a fix at the selected problem', () => {
    e = open(MD, { mode: 'source' });
    e.editor.problems.set(problems());
    expect(e.editor.problems.reveal('term')).toBe(true);
    expect(e.editor.problems.applyFix('term', 0)).toBe(true);
    expect(e.doc.text).toBe(MD.replace('Github', 'GitHub'));
    const caret = e.doc.text.indexOf('GitHub') + 'GitHub'.length;
    expect(e.doc.selection).toEqual({ anchor: caret, head: caret });
    expect(sourceText(e, 'term')).toBe('');
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe(MD);
  });
});

describe('navigation', () => {
  it('reveal selects the shown range (WYSIWYG: the link text; Source: the exact range) and marks the problem active', () => {
    e = open(MD);
    e.editor.problems.set(problems());
    expect(e.editor.problems.reveal('link')).toBe(true);
    const sel = e.view.state.selection;
    expect(e.view.state.doc.textBetween(sel.from, sel.to)).toBe('hotfix process');
    expect(e.editor.problems.state.get().activeId).toBe('link');
    expect(e.view.dom.querySelector('.ge-ed-problem-active--error')?.textContent).toBe('hotfix process');
    expect(e.editor.problems.reveal('missing')).toBe(false);
    // Moving the selection ends it.
    caretAt(e.view, 'Logs');
    expect(e.editor.problems.state.get().activeId).toBeNull();
    expect(e.view.dom.querySelector('.ge-ed-problem-active')).toBeNull();
    e.editor.setMode('source');
    expect(e.editor.problems.reveal('link')).toBe(true);
    expect(e.doc.selection).toEqual({ anchor: at('../guides/hotfix.md').from, head: at('../guides/hotfix.md').to });
    expect(e.ctl.cmView!.contentDOM.querySelector('.ge-ed-problem-active--error')?.textContent).toBe('../guides/hotfix.md');
  });

  it('reveal of a problem in a code block selects its exact text', () => {
    e = open(MD);
    e.editor.problems.set(problems());
    expect(e.editor.problems.reveal('secret')).toBe(true);
    expect(e.doc.selection).toEqual({ anchor: at('ghp_secret').from, head: at('ghp_secret').to });
  });

  it('next and previous go in document order from the cursor, wrap, and continue from the active problem', () => {
    e = open(MD, { options: { chrome: false } });
    e.editor.problems.set(problems());
    const order = ['title', 'spell', 'link', 'term', 'repeat', 'secret'];
    caretAt(e.view, 'Every', { before: true });
    expect(e.editor.problems.next()).toBe(true);
    expect(e.editor.problems.state.get().activeId).toBe('spell');
    const seen: string[] = [];
    for (let i = 0; i < 6; i++) {
      e.editor.problems.next();
      seen.push(e.editor.problems.state.get().activeId!);
    }
    expect(seen).toEqual(['link', 'term', 'repeat', 'secret', 'title', 'spell']);
    e.editor.problems.previous();
    expect(e.editor.problems.state.get().activeId).toBe('title');
    e.editor.problems.previous();
    expect(e.editor.problems.state.get().activeId).toBe('secret');
    // From the cursor (no active problem): previous is the last one before it.
    caretAt(e.view, 'Logs', { before: true });
    expect(e.editor.problems.state.get().activeId).toBeNull();
    e.editor.problems.previous();
    expect(e.editor.problems.state.get().activeId).toBe('term');
    expect(order).toContain('term');
    e.editor.problems.set([]);
    expect(e.editor.problems.next()).toBe(false);
    expect(e.editor.problems.state.get()).toEqual({ count: 0, activeId: null });
  });

  it('F8 / Shift-F8 work from the keyboard in both modes', () => {
    e = open(MD);
    e.editor.problems.set(problems());
    caretAt(e.view, 'Every', { before: true });
    expect(press(e.view, 'F8')).toBe(true);
    expect(e.editor.problems.state.get().activeId).toBe('spell');
    expect(press(e.view, 'F8', { shift: true })).toBe(true);
    expect(e.editor.problems.state.get().activeId).toBe('title');
    e.editor.setMode('source');
    const cm = e.ctl.cmView!;
    cm.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'F8', bubbles: true, cancelable: true }));
    expect(e.editor.problems.state.get().activeId).not.toBeNull();
    const first = e.editor.problems.state.get().activeId;
    cm.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'F8', bubbles: true, cancelable: true }));
    expect(e.editor.problems.state.get().activeId).not.toBe(first);
    e.editor.problems.set([]);
    expect(press(e.view, 'F8')).toBe(false);
  });
});

describe('the problem card', () => {
  it('opens for the problem at the cursor with Mod-. and shows severity, rule, position, message, fixes and actions', () => {
    e = open(MD);
    e.editor.problems.set(problems());
    caretAt(e.view, 'pip');
    expect(press(e.view, '.', { mod: true })).toBe(true);
    const c = card(e);
    expect(c.hidden).toBe(false);
    expect(c.getAttribute('role')).toBe('dialog');
    expect(c.querySelector('.ge-ed-pc__sev')!.textContent).toBe('Warning');
    expect(c.querySelector('.ge-ed-pc__rule')!.textContent).toBe('spelling/misspelled');
    expect(c.querySelector('.ge-ed-pc__pos')!.textContent).toBe('2 of 6');
    expect(c.querySelector('.ge-ed-pc__msg')!.textContent).toBe('Possible misspelling: “pipline” (English)');
    const fixes = Array.from(c.querySelectorAll<HTMLButtonElement>('.ge-ed-pc__fix'));
    expect(fixes.map((b) => b.textContent)).toEqual(['pipeline', 'piping']);
    expect(fixes[0]!.classList.contains('is-primary')).toBe(true);
    expect(fixes[0]!.title).toBe('Press to apply “pipeline”');
    const actions = Array.from(c.querySelectorAll<HTMLButtonElement>('.ge-ed-pc__action'));
    expect(actions.map((b) => [b.textContent, b.title])).toEqual([
      ['Add to project dictionary', 'Press to add to project dictionary'],
      ['Ignore once', 'Press to ignore once'],
    ]);
    for (const b of c.querySelectorAll('button')) expect(b.title).toMatch(/^Press to /);
    // The keyboard is in the card, on its first fix.
    expect(document.activeElement).toBe(fixes[0]);
    expect(e.editor.problems.state.get().activeId).toBe('spell');
    // Escape closes it and gives the editor the focus back.
    fixes[0]!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(c.hidden).toBe(true);
    expect(e.editor.problems.state.get().activeId).toBeNull();
  });

  it('fix buttons apply the fix and emit problem-fix; action buttons emit problem-action', () => {
    e = open(MD);
    const ev = events(e);
    e.editor.problems.set(problems());
    e.editor.problems.reveal('spell', { openCard: true });
    const c = card(e);
    c.querySelector<HTMLButtonElement>('[data-action="add-word-project"]')!.click();
    expect(ev.filter((x) => x.type === 'problem-action')).toEqual([{ type: 'problem-action', id: 'spell', action: 'add-word-project' }]);
    expect(c.hidden).toBe(false);
    c.querySelectorAll<HTMLButtonElement>('.ge-ed-pc__fix')[1]!.click();
    expect(e.doc.text).toContain('the same piping.');
    expect(ev.filter((x) => x.type === 'problem-fix')).toEqual([{ type: 'problem-fix', id: 'spell', fixIndex: 1 }]);
    expect(ev.some((x) => x.type === 'problems-changed')).toBe(false);
    // The problem is gone, so is its card.
    expect(c.hidden).toBe(true);
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe(MD);
  });

  it('gives the editor the focus after a fix pressed while the focus was elsewhere (Mod-Z undoes it at once)', () => {
    e = open(MD);
    e.editor.problems.set(problems());
    e.editor.problems.reveal('spell', { openCard: true });
    // The focus is outside the editor (a list row of the app, say); the card buttons keep it there on mousedown.
    const outside = document.createElement('button');
    document.body.append(outside);
    outside.focus();
    expect(document.activeElement).toBe(outside);
    card(e).querySelectorAll<HTMLButtonElement>('.ge-ed-pc__fix')[0]!.click();
    expect(e.doc.text).toContain('the same pipeline.');
    expect(e.view.hasFocus()).toBe(true);
    outside.remove();
  });

  it('moves with its arrows and F8, and refreshes when the problems change', () => {
    e = open(MD);
    e.editor.problems.set(problems());
    e.editor.problems.reveal('link', { openCard: true });
    const c = card(e);
    expect(c.querySelector('.ge-ed-pc__pos')!.textContent).toBe('3 of 6');
    c.querySelector<HTMLButtonElement>('[aria-label="Next problem"]')!.click();
    expect(c.hidden).toBe(false);
    expect(c.querySelector('.ge-ed-pc__rule')!.textContent).toBe('terms/glossary');
    expect(e.editor.problems.state.get().activeId).toBe('term');
    c.dispatchEvent(new KeyboardEvent('keydown', { key: 'F8', shiftKey: true, bubbles: true, cancelable: true }));
    expect(c.querySelector('.ge-ed-pc__rule')!.textContent).toBe('link/broken-internal');
    // New fixes for the shown problem (e.g. "More suggestions…") update the open card.
    const list = problems();
    list[1] = {
      ...list[1]!,
      fixes: [...list[1]!.fixes, { label: 'Change to guides/other.md', edits: [{ ...at('../guides/hotfix.md'), insert: 'guides/other.md' }] }],
    };
    e.editor.problems.set(list);
    expect(c.hidden).toBe(false);
    expect(c.querySelectorAll('.ge-ed-pc__fix')).toHaveLength(3);
    // Dropped from the list: the card closes.
    e.editor.problems.set(list.filter((p) => p.id !== 'link'));
    expect(c.hidden).toBe(true);
  });

  it('disables fix buttons in read-only mode and for stale fixes', () => {
    e = open(MD);
    e.editor.problems.set(problems());
    const bracket = e.doc.text.indexOf('[hotfix');
    e.doc.apply([{ from: bracket, to: bracket, insert: 'the ' }], { userEvent: 'input.type' });
    e.editor.problems.reveal('link', { openCard: true });
    const c = card(e);
    const fixes = () => Array.from(c.querySelectorAll<HTMLButtonElement>('.ge-ed-pc__fix'));
    expect(fixes().map((b) => b.disabled)).toEqual([false, true]);
    e.editor.setReadOnly(true);
    expect(fixes().map((b) => b.disabled)).toEqual([true, true]);
  });

  it('opens on hover after a short delay and closes when the pointer leaves', () => {
    vi.useFakeTimers();
    e = open(MD);
    e.editor.problems.set(problems());
    const target = e.view.dom.querySelector('[data-problem="term"]')!;
    target.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: 1, clientY: 1 }));
    expect(card(e).hidden).toBe(true);
    vi.advanceTimersByTime(400);
    expect(card(e).hidden).toBe(false);
    expect(card(e).querySelector('.ge-ed-pc__rule')!.textContent).toBe('terms/glossary');
    // Hovering does not move the focus or the selection.
    expect(card(e).contains(document.activeElement)).toBe(false);
    e.view.dom.querySelector('h1')!.dispatchEvent(new MouseEvent('mousemove', { bubbles: true }));
    vi.advanceTimersByTime(400);
    expect(card(e).hidden).toBe(true);
  });

  it('closes when the selection moves on, on mode switches, and with Escape in the editor', () => {
    e = open(MD);
    e.editor.problems.set(problems());
    e.editor.problems.reveal('term', { openCard: true });
    caretAt(e.view, 'Logs');
    expect(card(e).hidden).toBe(true);
    e.editor.problems.reveal('term', { openCard: true });
    e.editor.setMode('source');
    expect(card(e).hidden).toBe(true);
    e.editor.problems.reveal('term', { openCard: true });
    expect(card(e).hidden).toBe(false);
    e.ctl.cmView!.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    expect(card(e).hidden).toBe(true);
    e.editor.setMode('wysiwyg');
    e.editor.problems.reveal('term', { openCard: true });
    expect(press(e.view, 'Escape')).toBe(true);
    expect(card(e).hidden).toBe(true);
    expect(press(e.view, 'Escape')).toBe(false);
  });

  it('a card opened while the previous one is still being placed waits for the view to scroll to it (F8 held down)', () => {
    // Frames by hand: the view scrolls to the next problem in a frame that runs after the key press.
    let nextId = 1;
    const pending = new Map<number, FrameRequestCallback>();
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      pending.set(nextId, cb);
      return nextId++;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => void pending.delete(id));
    const frame = () => {
      const due = [...pending.values()];
      pending.clear();
      for (const cb of due) cb(0);
    };
    let scrolled = false;
    const rect = (top: number) => ({ left: 10, right: 60, top, bottom: top + 20, width: 50, height: 20, x: 10, y: top, toJSON: () => ({}) }) as DOMRect;
    const originalRect = Element.prototype.getBoundingClientRect;
    const originalRects = Element.prototype.getClientRects;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      if (this.classList.contains('ge-ed-scroller')) return { ...rect(0), bottom: 500, height: 500 } as DOMRect;
      const id = this.getAttribute('data-problem');
      if (id === 'spell') return rect(100);
      if (id === 'term') return rect(scrolled ? 300 : 900);
      return originalRect.call(this);
    };
    Element.prototype.getClientRects = function (this: Element) {
      return this.hasAttribute('data-problem') ? ([this.getBoundingClientRect()] as unknown as DOMRectList) : originalRects.call(this);
    };
    try {
      e = open(MD);
      e.editor.problems.set(problems());
      e.editor.problems.reveal('spell', { openCard: true });
      frame(); // first frame of the placement of the first card
      e.editor.problems.reveal('term', { openCard: true }); // the next problem, off screen until the view scrolls
      frame();
      scrolled = true; // the view's own scroll ran in that frame, after the placement callbacks
      frame();
      frame();
      expect(card(e).hidden).toBe(false);
      expect(card(e).querySelector('.ge-ed-pc__rule')!.textContent).toBe('terms/glossary');
      // A problem that really is out of view still closes the card on the next placement.
      scrolled = false;
      e.view.dom.closest('.ge-ed-scroller')!.dispatchEvent(new Event('scroll'));
      frame();
      frame();
      expect(card(e).hidden).toBe(true);
    } finally {
      Element.prototype.getBoundingClientRect = originalRect;
      Element.prototype.getClientRects = originalRects;
      vi.unstubAllGlobals();
    }
  });

  it('is not built without chrome', () => {
    e = open(MD, { options: { chrome: false } });
    e.editor.problems.set(problems());
    expect(e.editor.problems.reveal('term', { openCard: true })).toBe(true);
    expect(card(e)).toBeNull();
  });
});

/** The problems of `MD` re-anchored in `text` by their surrounding text (dropped when it changed), like the app does. */
function reanchored(text: string): EditorProblem[] {
  const out: EditorProblem[] = [];
  for (const p of problems()) {
    const start = Math.max(0, p.from - 8);
    const context = MD.slice(start, p.to + 8);
    const found = text.indexOf(context);
    if (found < 0 || text.indexOf(context, found + 1) >= 0) continue;
    const delta = found - start;
    const shift = (r: { from: number; to: number }) => ({ from: r.from + delta, to: r.to + delta });
    out.push({ ...p, ...shift(p), fixes: p.fixes.map((f) => ({ ...f, edits: f.edits.map((x) => ({ ...x, ...shift(x) })) })) });
  }
  return out;
}

/**
 * The app's shared editor subscribes to the document's changes before the editor does, and may set problems from
 * there (re-anchored to the new text) while a view is still in the middle of its update.
 */
function openWithListener(mode: EditorMode, recompute: (text: string) => EditorProblem[]): Opened {
  installLayoutStubs();
  const doc = createCanonicalDocument({ text: MD, encoding: DEFAULT_ENCODING, baseBlobOid: 'base' });
  const parent = document.createElement('div');
  document.body.append(parent);
  let editor: EditorController | null = null;
  doc.changes.subscribe((c) => editor?.problems.set(recompute(c.text)));
  const host = testHost();
  editor = createEditor({ parent, document: doc, mode, path: 'docs/guides/deploy.md' as never, style: DEFAULT_REPO_STYLE, host });
  editor.problems.set(recompute(doc.text));
  const ed = editor;
  const ctl = editor as unknown as Controller;
  return {
    doc,
    editor: ed,
    ctl,
    parent,
    host,
    get view() {
      return ctl.pmView!;
    },
    destroy() {
      ed.destroy();
      parent.remove();
    },
  };
}

describe('set() while a change is being applied', () => {
  it('WYSIWYG typing: problems set from a change listener are not mapped twice and views stay consistent', () => {
    e = openWithListener('wysiwyg', reanchored);
    const errors = events(e).filter((x) => x.type === 'error');
    caretAt(e.view, 'Every', { before: true });
    type(e.view, 'Now ');
    expect(errors).toEqual([]);
    expect(shownText(e, 'spell')).toBe('pipline');
    expect(shownText(e, 'link')).toBe('hotfix process');
    expect(shownText(e, 'repeat')).toBe(' the');
    expect(e.editor.problems.applyFix('term', 0)).toBe(true);
    expect(e.doc.text).toContain('for GitHub.');
    assertProjectionInSync(e.doc.text, e.doc.projection);
  });

  it('Source typing: no view is updated in the middle of its own update', () => {
    e = openWithListener('source', reanchored);
    cmType(e, 0, 'Intro\n\n');
    expect(sourceText(e, 'spell')).toBe('pipline');
    expect(sourceText(e, 'link')).toBe('../guides/hotfix.md');
    const spellAt = e.doc.text.indexOf('pipline');
    cmType(e, spellAt + 3, 'X');
    // Re-set by the listener against the new text: "pipXline" no longer matches, the others moved.
    expect(sourceText(e, 'term')).toBe('Github');
    e.editor.setMode('wysiwyg');
    expect(shownText(e, 'term')).toBe('Github');
    expect(shownText(e, 'link')).toBe('hotfix process');
  });

  it('undo and fixes: problems set from the listener follow the new text', () => {
    e = openWithListener('wysiwyg', reanchored);
    expect(e.editor.problems.applyFix('term', 0)).toBe(true);
    e.editor.exec({ type: 'undo' });
    expect(e.doc.text).toBe(MD);
    expect(shownText(e, 'term')).toBe('Github');
    expect(shownText(e, 'spell')).toBe('pipline');
    e.editor.setMode('source');
    expect(sourceText(e, 'term')).toBe('Github');
  });

  it("set() from the editor's own change event: both views show the problems at the new offsets", () => {
    // Regression: the `change` event is emitted before the Source view mirrors the change; a set() from it patched
    // marks at new-text offsets onto the old CodeMirror doc, and the mirror then shifted them by the edit again.
    e = open(MD);
    const o = e;
    e.editor.setMode('source');
    e.editor.setMode('wysiwyg');
    // Every change brings a new problem (a new id), so each set() from the event changes the views.
    let n = 0;
    const recompute = (text: string): EditorProblem[] => [
      ...problems(text),
      { id: `tag-${n++}`, ...at('tag runs', 'tag', text), severity: 'warning', rule: 'r', message: 'm', fixes: [], actions: [] },
    ];
    e.editor.problems.set(recompute(MD));
    e.editor.events.subscribe((ev) => {
      if (ev.type === 'change') o.editor.problems.set(recompute(ev.text));
    });
    const check = (): void => {
      expect(shownTextIn(o, 'spell')).toBe('pipline');
      expect(shownTextIn(o, 'title')).toBe('Deploy to production');
      expect(shownTextIn(o, 'term')).toBe('Github');
      expect(shownTextIn(o, `tag-${n - 1}`)).toBe('tag');
    };
    const shownTextIn = (x: Opened, id: string): string => (x.editor.mode === 'source' ? sourceText(x, id) : shownText(x, id));
    // An app edit while WYSIWYG is shown (the hidden Source view mirrors it).
    e.doc.apply([{ from: 0, to: 0, insert: 'XYZ ' }]);
    check();
    e.editor.setMode('source');
    check();
    // An app edit while Source is shown.
    e.doc.apply([{ from: 0, to: 0, insert: 'More ' }]);
    check();
    e.editor.setMode('wysiwyg');
    check();
    // WYSIWYG typing with the Source view created.
    caretAt(e.view, 'Every', { before: true });
    type(e.view, 'Now ');
    check();
    e.editor.setMode('source');
    check();
    // Source typing.
    cmType(e, 0, 'A ');
    check();
    e.editor.setMode('wysiwyg');
    check();
    assertProjectionInSync(e.doc.text, e.doc.projection);
  });

  it('typing in Source into the active problem ends it without disturbing the view', () => {
    e = open(MD, { mode: 'source' });
    e.editor.problems.set(problems());
    expect(e.editor.problems.reveal('term', { openCard: true })).toBe(true);
    expect(e.editor.problems.state.get().activeId).toBe('term');
    const v = e.ctl.cmView!;
    v.dispatch(v.state.replaceSelection('GitHub'), { userEvent: 'input.type' });
    expect(e.doc.text).toBe(MD.replace('Github', 'GitHub'));
    expect(e.editor.problems.state.get()).toEqual({ count: 5, activeId: null });
    expect(card(e).hidden).toBe(true);
    expect(e.ctl.cmView!.contentDOM.querySelector('.ge-ed-problem-active')).toBeNull();
    cmType(e, 0, 'More ');
    expect(sourceText(e, 'spell')).toBe('pipline');
  });

  it('typing in WYSIWYG into the active problem ends it too', () => {
    e = open(MD);
    e.editor.problems.set(problems());
    e.editor.problems.reveal('term', { openCard: true });
    type(e.view, 'GitHub');
    expect(e.doc.text).toBe(MD.replace('Github', 'GitHub'));
    expect(e.editor.problems.state.get()).toEqual({ count: 5, activeId: null });
    expect(e.view.dom.querySelector('.ge-ed-problem-active')).toBeNull();
  });
});

describe('native spellcheck', () => {
  it('toggles the spellcheck attribute of both surfaces live', () => {
    e = open(MD, { options: { spellcheck: { enabled: true, languages: ['en-US'] } } });
    expect(e.view.dom.getAttribute('spellcheck')).toBe('true');
    expect(e.view.dom.getAttribute('lang')).toBe('en-US');
    e.editor.setNativeSpellcheck(false);
    expect(e.view.dom.getAttribute('spellcheck')).toBe('false');
    expect(e.view.dom.getAttribute('lang')).toBe('en-US');
    // The Source view created later starts with the current value.
    e.editor.setMode('source');
    const cm = e.ctl.cmView!;
    expect(cm.contentDOM.getAttribute('spellcheck')).toBe('false');
    e.editor.setNativeSpellcheck(true);
    expect(cm.contentDOM.getAttribute('spellcheck')).toBe('true');
    expect(cm.contentDOM.getAttribute('lang')).toBe('en-US');
    expect(e.view.dom.getAttribute('spellcheck')).toBe('true');
    // Nested code editors never spellcheck.
    e.editor.setMode('wysiwyg');
    for (const el of e.view.dom.querySelectorAll('.ge-ed-code .cm-content')) expect(el.getAttribute('spellcheck')).toBe('false');
  });

  it('never underlines inline code or code blocks, in WYSIWYG and Source (regression: `deploy/production.yaml` was underlined)', () => {
    const text = 'The bake time is set in `deploy/production.yaml`. Longer bake times.\n\n```yaml\nbake: 15m\n```\n\n    indented code\n';
    e = open(text, { options: { spellcheck: { enabled: true, languages: ['en-US'] } } });
    expect(e.view.dom.getAttribute('spellcheck')).toBe('true');
    const code = e.view.dom.querySelector('p code')!;
    expect(code.textContent).toBe('deploy/production.yaml');
    expect(code.getAttribute('spellcheck')).toBe('false');
    e.editor.setMode('source');
    const cm = e.ctl.cmView!;
    expect(cm.contentDOM.getAttribute('spellcheck')).toBe('true');
    const off = [...cm.contentDOM.querySelectorAll('[spellcheck="false"]')].map((el) => el.textContent);
    expect(off).toEqual(['`deploy/production.yaml`', '```yaml', 'bake: 15m', '```', 'indented code']);
    // The prose around it keeps the browser's spellchecker.
    const prose = [...cm.contentDOM.querySelectorAll('.cm-line')].find((l) => l.textContent!.startsWith('The bake'))!;
    expect(prose.firstChild!.nodeType).toBe(Node.TEXT_NODE);
  });
});

describe('ProblemStore (mapping rules)', () => {
  const TEXT = 'alpha beta gamma delta';
  const p = (id: string, word: string, fixes: EditorProblem['fixes'] = []): EditorProblem => ({
    id,
    from: TEXT.indexOf(word),
    to: TEXT.indexOf(word) + word.length,
    severity: 'warning',
    rule: 'r',
    message: 'm',
    fixes,
    actions: [],
  });

  it('shifts problems after an edit, keeps those before, removes touched ones (adjacent included)', () => {
    const s = new ProblemStore();
    s.set([p('a', 'alpha'), p('b', 'beta'), p('g', 'gamma'), p('d', 'delta')], TEXT);
    // Insert right after "beta" (adjacent): touches beta only.
    const r = s.map([{ from: 10, to: 10, insert: 'XX' }], 'alpha betaXX gamma delta');
    expect(r).toEqual({ removed: ['b'], restored: [] });
    expect(s.list.map((x) => [x.id, x.from, x.to])).toEqual([
      ['a', 0, 5],
      ['g', 13, 18],
      ['d', 19, 24],
    ]);
    expect(s.map([], 'alpha betaXX gamma delta')).toEqual({ removed: [], restored: [] });
  });

  it('maps fix edits, marks a fix stale when its own edit is touched, and verifies text before planning', () => {
    const s = new ProblemStore();
    const g = TEXT.indexOf('gamma');
    s.set(
      [
        p('g', 'gamma', [
          { label: 'Gamma', edits: [{ from: g, to: g + 1, insert: 'G' }] },
          { label: 'Swap', edits: [{ from: 0, to: 5, insert: 'ALPHA' }] },
        ]),
      ],
      TEXT,
    );
    let text = TEXT;
    const edit = (from: number, to: number, insert: string) => {
      text = text.slice(0, from) + insert + text.slice(to);
      s.map([{ from, to, insert }], text);
    };
    edit(TEXT.indexOf('delta'), TEXT.indexOf('delta'), 'very ');
    expect(s.planFix('g', 0, text)).toEqual([{ from: g, to: g + 1, insert: 'G' }]);
    edit(1, 2, 'L');
    expect(s.planFix('g', 1, text)).toBeNull();
    expect(s.get('g')!.fixes[1]!.stale).toBe(true);
    edit(6, 6, 'big ');
    expect(s.planFix('g', 0, text)).toEqual([{ from: g + 4, to: g + 5, insert: 'G' }]);
    // A text that does not match the quote is refused.
    expect(s.planFix('g', 0, text.replace('gamma', 'gamme'))).toBeNull();
  });

  it('brings removed problems back when a change restores the text they were removed from (B8)', () => {
    const s = new ProblemStore();
    const g = TEXT.indexOf('gamma');
    s.set([p('b', 'beta'), p('g', 'gamma', [{ label: 'Gamma', edits: [{ from: g, to: g + 5, insert: 'Gamma' }] }])], TEXT);
    let text = TEXT;
    const edit = (from: number, to: number, insert: string) => {
      text = text.slice(0, from) + insert + text.slice(to);
      return s.map([{ from, to, insert }], text);
    };
    // Typing into "gamma" removes it; deleting what was typed brings it back with its fix.
    expect(edit(g + 2, g + 2, 'XY').removed).toEqual(['g']);
    const v = s.version;
    expect(edit(g + 2, g + 4, '').restored.map((x) => [x.id, x.from, x.to])).toEqual([['g', g, g + 5]]);
    expect(s.version).toBe(v + 1);
    expect(s.list.map((x) => x.id)).toEqual(['b', 'g']);
    expect(s.planFix('g', 0, text)).toEqual([{ from: g, to: g + 5, insert: 'Gamma' }]);
    // A text that only has the same length does not bring anything back.
    expect(edit(g, g + 5, 'GAMMA').removed).toEqual(['g']);
    expect(edit(0, 5, 'ALPHA').restored).toEqual([]);
    // Undoing both changes in one step restores the text and the problem.
    const both = edit(0, g + 5, 'alpha beta gamma');
    expect(both.restored.map((x) => x.id)).toEqual(['g']);
    expect(both.removed).toEqual(['b']);
    // A problem whose id was set again meanwhile is not doubled.
    s.set([p('a', 'alpha')], text);
    expect(edit(5, 5, '!').removed).toEqual(['a']);
    s.set([{ ...p('a', 'beta'), from: 7, to: 11 }], text);
    expect(edit(5, 6, '').restored).toEqual([]);
    expect(s.list.map((x) => [x.id, x.from, x.to])).toEqual([['a', 6, 10]]);
    // `remove` with the text before a fix keeps the problem for an undo of that fix.
    s.set([p('d', 'delta')], text);
    const d = TEXT.indexOf('delta');
    const kept = { problem: s.snapshot('d')!, before: text };
    edit(0, 0, 'Z');
    expect(s.remove('d', kept)).toBe(true);
    expect(edit(0, 1, '').restored.map((x) => [x.id, x.from])).toEqual([['d', d]]);
  });

  it('forgets kept problems the app no longer has (`known`), and keeps nothing for a change to the same text', () => {
    const s = new ProblemStore();
    s.set([p('a', 'alpha'), p('b', 'beta')], TEXT);
    let text = TEXT;
    const edit = (from: number, to: number, insert: string) => {
      text = text.slice(0, from) + insert + text.slice(to);
      return s.map([{ from, to, insert }], text);
    };
    expect(edit(0, 1, 'A').removed).toEqual(['a']);
    expect(edit(6, 7, 'B').removed).toEqual(['b']);
    // The app still has "a" (outdated), not "b".
    s.set([], text, ['a']);
    expect(edit(6, 7, 'b').restored).toEqual([]);
    expect(edit(0, 1, 'a').restored.map((x) => x.id)).toEqual(['a']);
    // Replacing text by the same text removes what it touches, and keeps nothing to restore.
    expect(edit(0, 5, 'alpha')).toEqual({ removed: ['a'], restored: [] });
    expect(edit(0, 0, 'Z').restored).toEqual([]);
    expect(edit(0, 1, '').restored).toEqual([]);
  });

  it('reports what the views must change on set()', () => {
    const s = new ProblemStore();
    let r = s.set([p('a', 'alpha'), p('b', 'beta')], TEXT);
    expect([...r.removed]).toEqual([]);
    expect(r.added.map((x) => x.id)).toEqual(['a', 'b']);
    const v = s.version;
    r = s.set([p('a', 'alpha'), { ...p('b', 'beta'), message: 'new message' }], TEXT);
    expect(r.added).toEqual([]);
    expect(s.version).toBe(v);
    r = s.set([{ ...p('a', 'alpha'), severity: 'error' }, p('g', 'gamma')], TEXT);
    expect([...r.removed].sort()).toEqual(['a', 'b']);
    expect(r.added.map((x) => x.id)).toEqual(['a', 'g']);
    expect(s.version).toBe(v + 1);
  });
});
