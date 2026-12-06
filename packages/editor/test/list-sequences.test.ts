import { afterEach, describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { TextSelection } from 'prosemirror-state';
import type { Node as PMNode } from 'prosemirror-model';
import { assertProjectionInSync } from '@gitedit/md-bridge';
import { open, press, type, type Opened } from './helpers';

/**
 * Editing sessions over lists (FR-EDIT-02, FR-EDIT-04, FR-EDIT-15): random sequences of the keys that make, nest and
 * take back list items (Enter, Tab, Shift-Tab, Backspace, Delete), typing, Turn into list, undo, redo and Source
 * edits, on tight lists at the top level, in quotes and alerts, in items, as tasks and numbered. An empty first
 * sub-item right under an item's text has no tight encoding (CommonMark 5.2: an empty list item starts with a blank
 * line and so cannot interrupt a paragraph, and `-` under it is a setext underline; 5.3: the blank line that ends the
 * paragraph instead lies between two blocks of the item), so the printer writes a blank line in front of its list,
 * which makes the list loose while the sub-item is empty.
 *
 * After every step: the projection is in sync with the bytes and the view shows it; the heading before the list and
 * the paragraph after it keep their bytes while they are still there; text typed into a textblock that has text
 * changes no other byte; no correction of a key or typing step turns an item into something else. At the end the empty
 * items get text: a list is loose then only for a structure that has no tight encoding (two paragraphs in an item, a
 * paragraph after a sub-list, a sub-list that cannot interrupt the item's text), so no blank line the printer wrote
 * outlives what needed it. That holds for every list after sessions of keys and typing that never put two paragraphs
 * into an item; otherwise (the list stays loose as the user made it, and undo, redo, Turn into list or a paste project
 * it loose as written) for the lists that the printer's blank lines made loose (`forcedLoose`). Sessions with Source
 * edits skip it (the bytes are the user's). Undoing everything gives the original bytes back, and redoing it all the
 * session's bytes. Sizes `ED_LIST_RUNS` (default 300), seed `ED_LIST_SEED` (default: the fixed seed of every test run).
 */

const HEAD = '# Head\n\n';
const TAIL = '\n\nTail.\n';
const STARTS = [
  '- a\n- b',
  '- a\n  - s\n- b',
  '* a\n* b',
  '1. a\n2. b',
  '1) a\n   1) s\n2) b',
  '- [ ] a\n- [x] b',
  '- [ ] a\n  - s',
  '- a\n  - [ ] s',
  '> - a\n> - b',
  '> 1. a\n>    - s\n> 2. b',
  '> [!NOTE]\n> - a\n> - b',
  '> [!TIP]\n> 1. a\n> 2. b',
  '- p\n  - a\n  - b',
  '> - p\n>   1. a\n>   2. b',
  'Text:\n- a\n- b',
  '> Text:\n> - a',
];

type Step =
  | { readonly k: 'caret'; readonly block: number; readonly end: boolean }
  | { readonly k: 'key'; readonly key: 'Enter' | 'Tab' | 'Shift-Tab' | 'Backspace' | 'Delete' }
  | { readonly k: 'type'; readonly text: string }
  | { readonly k: 'subitem'; readonly times?: number }
  | { readonly k: 'clear' }
  | { readonly k: 'list'; readonly blockType: 'bulletList' | 'orderedList' | 'taskList' }
  | { readonly k: 'undo' }
  | { readonly k: 'redo' }
  | { readonly k: 'src'; readonly line: number; readonly del: boolean }
  | { readonly k: 'paste'; readonly plain: string | null; readonly html: string | null };

const caretArb: fc.Arbitrary<Step> = fc.record({ k: fc.constant('caret' as const), block: fc.nat(), end: fc.boolean() });
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: caretArb },
  { weight: 7, arbitrary: fc.record({ k: fc.constant('key' as const), key: fc.constantFrom('Enter', 'Tab', 'Shift-Tab', 'Backspace', 'Delete') }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant('type' as const), text: fc.constantFrom('x', 'yz') }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant('subitem' as const), times: fc.integer({ min: 1, max: 3 }) }) },
  { weight: 1, arbitrary: fc.constant({ k: 'clear' as const }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('list' as const), blockType: fc.constantFrom('bulletList', 'orderedList', 'taskList') }) },
  { weight: 1, arbitrary: fc.constant({ k: 'undo' as const }) },
  { weight: 1, arbitrary: fc.constant({ k: 'redo' as const }) },
  { weight: 1, arbitrary: fc.record({ k: fc.constant('src' as const), line: fc.nat(), del: fc.boolean() }) },
  {
    weight: 1,
    arbitrary: fc.oneof(
      fc.record({
        k: fc.constant('paste' as const),
        plain: fc.constantFrom('- \n', '- x\n-\n', '1. \n', '- [ ] \n', '-\n  - x\n', '* \n* y\n'),
        html: fc.constant(null),
      }),
      fc.record({
        k: fc.constant('paste' as const),
        plain: fc.constant(null),
        html: fc.constantFrom('<ul><li></li></ul>', '<ol><li></li><li>v</li></ol>', '<ul><li>u<ul><li></li></ul></li></ul>'),
      }),
    ),
  },
);

/** The steps after which every blank line in a list is one the printer wrote. */
const KEYS = new Set<Step['k']>(['caret', 'key', 'type', 'subitem', 'clear']);

const RUNS = Number(process.env['ED_LIST_RUNS'] ?? 300);
const SEED = process.env['ED_LIST_SEED'] !== undefined ? Number(process.env['ED_LIST_SEED']) : undefined;

const isList = (n: PMNode): boolean => n.type.name === 'bullet_list' || n.type.name === 'ordered_list';
const isItem = (n: PMNode): boolean => n.type.name === 'list_item' || n.type.name === 'task_item';
const isEmptyPara = (n: PMNode): boolean => n.type.name === 'paragraph' && n.textContent.trim() === '';

/** The textblocks of the document (positions of their content). */
function textblocks(doc: PMNode): number[] {
  const out: number[] = [];
  doc.descendants((n, pos) => {
    if (n.isTextblock) out.push(pos + 1);
    return !n.isTextblock;
  });
  return out;
}

/** The numbers of list items, task items, headings and alerts in `doc`. */
function itemCounts(doc: PMNode): string {
  const n = { list_item: 0, task_item: 0, heading: 0, alert: 0 };
  doc.descendants((c) => {
    if (c.type.name in n) n[c.type.name as keyof typeof n]++;
    return true;
  });
  return `${n.list_item}/${n.task_item}/${n.heading}/${n.alert}`;
}

/** Is `after` the text `before` with `n` characters inserted in one place? */
function insertedOnly(before: string, after: string, n: number): boolean {
  if (after.length !== before.length + n) return false;
  let p = 0;
  while (p < before.length && before[p] === after[p]) p++;
  let q = 0;
  while (q < before.length - p && before[before.length - 1 - q] === after[after.length - 1 - q]) q++;
  return p + q === before.length;
}

function inSync(o: Opened, label: string): void {
  try {
    assertProjectionInSync(o.doc.text, o.doc.projection);
  } catch (err) {
    throw new Error(`${label}: out of sync for ${JSON.stringify(o.doc.text)}: ${String(err)}`, { cause: err });
  }
  if (o.view.state.doc !== o.doc.projection.doc) throw new Error(`${label}: the view does not show the projection of ${JSON.stringify(o.doc.text)}`);
}

/**
 * Why a list may be loose although every list started tight: one of its items holds two blocks that have no tight
 * encoding next to each other (CommonMark): two paragraphs, a paragraph after a sub-list (it would be a lazy line of its
 * last item), or a sub-list after a paragraph that it cannot interrupt (an empty first item, a number other than 1).
 */
function needsBlankLine(item: PMNode, subLists = true): boolean {
  const kids: PMNode[] = [];
  item.forEach((c) => {
    if (!isEmptyPara(c)) kids.push(c);
  });
  for (let i = 1; i < kids.length; i++) {
    const a = kids[i - 1]!;
    const b = kids[i]!;
    if (a.type.name === 'paragraph' && b.type.name === 'paragraph') return true;
    if (isList(a) && b.type.name === 'paragraph') return true;
    if (subLists && a.type.name === 'paragraph' && isList(b)) {
      if (b.type.name === 'ordered_list' && b.attrs['start'] !== 1) return true;
      const first = b.firstChild;
      if (!first || first.firstChild?.type.name !== 'paragraph' || isEmptyPara(first.firstChild)) return true;
    }
  }
  return false;
}

/**
 * Does an item hold two paragraphs, or a paragraph after a sub-list (Delete at the end of an item)? Its list is loose as
 * the user made it from then on, also once the blocks are apart again (the item nested further, a paragraph emptied).
 */
function paragraphsApart(doc: PMNode): boolean {
  let hit = false;
  doc.descendants((n) => {
    if (hit) return false;
    if (isItem(n) && needsBlankLine(n, false)) hit = true;
    return !hit;
  });
  return hit;
}

/** Does an item hold a sub-list right under its text whose first item is empty (the state without a tight encoding)? */
function emptySubItemUnderText(doc: PMNode): boolean {
  let hit = false;
  doc.descendants((n) => {
    if (hit) return false;
    if (isItem(n))
      for (let i = 1; i < n.childCount; i++) {
        const a = n.child(i - 1);
        const b = n.child(i);
        const first = b.firstChild;
        if (a.type.name === 'paragraph' && !isEmptyPara(a) && isList(b) && first && first.childCount === 1 && isEmptyPara(first.firstChild!)) hit = true;
      }
    return !hit;
  });
  return hit;
}

/**
 * A loose list none of whose items needs a blank line. `all`: every loose list (the session only pressed keys and typed,
 * so every blank line in a list was written by the printer); otherwise only the ones loose by the printer's blank lines
 * (`forcedLoose`: after undo, redo, Source edits, Turn into list or a paste, a list is loose as its bytes are written).
 */
function looseWithoutReason(doc: PMNode, all: boolean): string | null {
  let bad: string | null = null;
  doc.descendants((n) => {
    if (bad) return false;
    if (isList(n) && n.attrs['tight'] === false && (all || n.attrs['forcedLoose'] === true)) {
      let reason = false;
      n.forEach((item) => {
        if (isItem(item) && needsBlankLine(item)) reason = true;
      });
      if (!reason) bad = n.toString();
    }
    return true;
  });
  return bad;
}

/** Puts the caret into every list item whose text is empty and types a letter there. */
function fillEmptyItems(o: Opened): void {
  for (let guard = 0; guard < 40; guard++) {
    let at = -1;
    o.view.state.doc.descendants((n, pos) => {
      if (at >= 0) return false;
      if (isItem(n) && n.firstChild && isEmptyPara(n.firstChild) && n.firstChild.content.size === 0) at = pos + 2;
      return true;
    });
    if (at < 0) return;
    o.view.dispatch(o.view.state.tr.setSelection(TextSelection.create(o.view.state.doc, at)));
    type(o.view, 'w');
  }
}

function run(o: Opened, step: Step): void {
  const view = o.view;
  switch (step.k) {
    case 'caret': {
      const blocks = textblocks(view.state.doc);
      const start = blocks[step.block % blocks.length]!;
      const node = view.state.doc.resolve(start).parent;
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, step.end ? start + node.content.size : start)));
      return;
    }
    case 'key':
      if (step.key === 'Shift-Tab') press(view, 'Tab', { shift: true });
      else press(view, step.key);
      return;
    case 'type':
      type(view, step.text);
      return;
    case 'subitem':
      // Enter, then Tab: a sub-item under the text (or a new item, where it cannot be nested), `times` levels deep.
      for (let t = 0; t < (step.times ?? 1); t++) {
        press(view, 'Enter');
        press(view, 'Tab');
      }
      return;
    case 'clear': {
      // The text of the textblock with the caret selected and deleted. A selected block (Delete at the end of a textblock
      // before an alert selects the alert) has no textblock: from the document's start that would select everything.
      const { $from } = view.state.selection;
      if (!$from.parent.isTextblock) return;
      const start = $from.start();
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, start, start + $from.parent.content.size)));
      press(view, 'Backspace');
      return;
    }
    case 'list':
      o.editor.exec({ type: 'setBlockType', blockType: step.blockType });
      return;
    case 'undo':
      o.editor.exec({ type: 'undo' });
      return;
    case 'redo':
      o.editor.exec({ type: 'redo' });
      return;
    case 'paste': {
      const clipboardData = {
        getData: (t: string) => (t === 'text/html' ? (step.html ?? '') : t === 'text/plain' ? (step.plain ?? '') : ''),
        files: [],
        types: [...(step.html ? ['text/html'] : []), ...(step.plain ? ['text/plain'] : [])],
      };
      const ev = Object.assign(new Event('paste', { cancelable: true }), { clipboardData }) as unknown as ClipboardEvent;
      view.someProp('handlePaste', (f) => f(view, ev, view.state.doc.slice(0, 0)));
      return;
    }
    case 'src': {
      // A Source edit inside the list: a letter typed at the end of one of its lines, or the last character deleted.
      const text = o.doc.text;
      const from = HEAD.length;
      const to = text.lastIndexOf(TAIL) >= from ? text.lastIndexOf(TAIL) : text.length;
      const ends: number[] = [];
      for (let i = from; i <= to; i++) if (i === to || text[i] === '\n') ends.push(i);
      // Nothing between the heading and the paragraph after the list (all of it deleted): no line to edit.
      if (ends.length === 0) return;
      const end = ends[step.line % ends.length]!;
      if (step.del) {
        if (end > from && text[end - 1] !== '\n') o.doc.apply([{ from: end - 1, to: end, insert: '' }], { userEvent: 'delete.backward' });
      } else o.doc.apply([{ from: end, to: end, insert: 'q' }], { userEvent: 'input.type' });
      return;
    }
  }
}

let e: Opened | null = null;
afterEach(() => {
  e?.destroy();
  e = null;
});

/**
 * What a session found: the first step that changed the bytes around the list, a list loose without a reason once the
 * empty items have text, and the text after undoing everything.
 */
interface Session {
  readonly broken: string | null;
  readonly loose: string | null;
  readonly undone: string;
  /** Whether it reached an empty first sub-item under an item's text. */
  readonly hit: boolean;
}

/** One session from `start`: the steps (the projection checked after each), the empty items filled, everything undone. */
function session(start: string, steps: readonly Step[]): Session {
  e?.destroy();
  e = open(HEAD + start + TAIL);
  const o = e;
  inSync(o, 'open');
  // The items the editor's command made are the ones the bytes mean: a correction may change a list's `tight` (the
  // blank line in front of an empty first sub-item), never turn an empty sub-item into text or a setext heading, or a
  // task item into a list item, or an alert into a quote (in an item it would be one, as on GitHub).
  let changed: string | null = null;
  const apply = o.doc.applyTransaction.bind(o.doc);
  o.doc.applyTransaction = (before, after, opts) => {
    const r = apply(before, after, opts);
    if (r.projection.doc !== after && itemCounts(r.projection.doc) !== itemCounts(after))
      changed ??= `${after.toString()} -> ${r.projection.doc.toString()} for ${JSON.stringify(r.text)}`;
    return r;
  };
  let keys = true;
  let source = false;
  let hit = false;
  let broken: string | null = null;
  // Whether the heading before the list and the paragraph after it are where they started (outside the list), and
  // whether their bytes are still checked: a Source edit that brings one back out of the list leaves the bytes it had in
  // there (`  Tail.` after the list, a paragraph to CommonMark), which are the user's from then on.
  let headIn = true;
  let tailIn = true;
  let checkHead = true;
  let checkTail = true;
  for (const [i, step] of steps.entries()) {
    // Text typed into a textblock that has text changes no other byte: the bytes are the old ones with the text
    // inserted in one place (FR-EDIT-02), also after a Source edit or a paste. Typing into an empty item may take back a
    // blank line the printer wrote. A space the textblock shows at an edge but its bytes do not have (Enter in front of
    // a line break a Source edit wrote) is written once text is typed in front of it.
    const sel = o.view.state.selection;
    const shown = sel.$from.parent.textContent;
    const before = step.k === 'type' && sel.empty && shown.trim() !== '' && shown === shown.trim() ? o.doc.text : null;
    changed = null;
    run(o, step);
    if (changed !== null && KEYS.has(step.k) && broken === null) broken = `step ${i} ${JSON.stringify(step)}: ${changed}`;
    if (before !== null && broken === null && !insertedOnly(before, o.doc.text, step.k === 'type' ? step.text.length : 0))
      broken = `step ${i} ${JSON.stringify(step)}: ${JSON.stringify(before)} -> ${JSON.stringify(o.doc.text)}`;
    if (!KEYS.has(step.k) || paragraphsApart(o.view.state.doc)) keys = false;
    if (step.k === 'src') source = true;
    const label = `step ${i} ${JSON.stringify(step)}`;
    inSync(o, label);
    hit ||= emptySubItemUnderText(o.view.state.doc);
    // The blocks around the list keep their bytes while they are there and something with bytes is next to them (an
    // empty paragraph has none) (FR-EDIT-02).
    const doc = o.view.state.doc;
    const hasBytes = (n: PMNode | null): boolean => !!n && !(n.type.name === 'paragraph' && n.content.size === 0);
    const head = doc.firstChild?.type.name === 'heading' && doc.firstChild.textContent === 'Head' && doc.childCount > 1 && hasBytes(doc.child(1));
    const tail =
      doc.lastChild?.type.name === 'paragraph' && doc.lastChild.textContent === 'Tail.' && doc.childCount > 1 && hasBytes(doc.child(doc.childCount - 2));
    if (step.k === 'src') {
      if (head && !headIn) checkHead = false;
      if (tail && !tailIn) checkTail = false;
    }
    headIn = head;
    tailIn = tail;
    if (((checkHead && head && !o.doc.text.startsWith(HEAD)) || (checkTail && tail && !o.doc.text.endsWith(TAIL))) && broken === null)
      broken = `${label}: ${JSON.stringify(o.doc.text)}`;
  }
  // Source edits write the user's bytes (a blank line typed in front of a sub-item stays theirs, a `-` under a line of an
  // item makes it a setext heading).
  let loose: string | null = null;
  if (!source) {
    fillEmptyItems(o);
    inSync(o, 'filled');
    const bad = looseWithoutReason(o.view.state.doc, keys);
    if (bad) loose = `${JSON.stringify(o.doc.text)}: ${bad}`;
  }
  // Undo everything, then redo it all: redo gives the session's bytes back.
  const last = o.doc.text;
  let undos = 0;
  for (; undos < 80 && o.doc.canUndo; undos++) o.editor.exec({ type: 'undo' });
  inSync(o, 'undone');
  const undone = o.doc.text;
  for (let k = 0; k < undos; k++) o.editor.exec({ type: 'redo' });
  inSync(o, 'redone');
  if (o.doc.text !== last && broken === null) broken = `redo: ${JSON.stringify(last)} -> ${JSON.stringify(o.doc.text)}`;
  return { broken, loose, undone, hit };
}

/** The bytes kept around the list, no list loose without a reason, the original bytes after undoing everything. */
const ok = (start: string): unknown[] => [null, null, HEAD + start + TAIL];
const found = (r: Session): unknown[] => [r.broken, r.loose, r.undone];

/** The caret step to the start of the textblock whose text is `text` in `start`, opened as a session opens it. */
function blockOf(start: string, text: string): Step {
  e?.destroy();
  e = open(HEAD + start + TAIL);
  const doc = e.view.state.doc;
  const k = textblocks(doc).findIndex((b) => doc.resolve(b).parent.textContent === text);
  if (k < 0) throw new Error(`no textblock "${text}"`);
  return { k: 'caret', block: k, end: false };
}

const enter: Step = { k: 'key', key: 'Enter' };
const tab: Step = { k: 'key', key: 'Tab' };
const nest = (times: number): Step => ({ k: 'subitem', times });

describe('editing sessions over lists (FR-EDIT-02, FR-EDIT-04)', () => {
  // Sessions the random ones found (they failed at the top level and in a quote before the md-bridge fixes), from the
  // start of the first item's text "a" of a list at the top level, in a quote, in an alert, numbered, as tasks and nested.
  const LISTS = ['- a\n- b', '> - a\n> - b', '> [!NOTE]\n> - a\n> - b', '1. a\n2. b', '- [ ] a\n- [x] b', '- p\n  - a\n  - b'];
  it.each(LISTS)('%j: Enter and Tab three levels deep, then Enter (an empty item nested under text)', (start) => {
    expect(found(session(start, [blockOf(start, 'a'), nest(3), enter]))).toEqual(ok(start));
  });
  it.each(LISTS)('%j: Enter and Tab twice, Enter, Tab, Enter and Tab', (start) => {
    expect(found(session(start, [blockOf(start, 'a'), nest(2), enter, tab, nest(1)]))).toEqual(ok(start));
  });
  it.each(LISTS)('%j: Enter and Tab three levels deep, then Enter in the outermost empty item', (start) => {
    const first = blockOf(start, 'a');
    // The outermost item's text is the textblock where "a" was: the items nested under it are empty.
    expect(found(session(start, [first, nest(3), first, enter]))).toEqual(ok(start));
  });

  // Sessions the random ones found over empty task items (a task item without text writes `- [ ]` on a line of its own,
  // a paragraph to the parser): an empty first sub-item under it (Enter and Tab after its text was deleted, a pasted
  // empty item turned into a task) and a second paragraph in its sub-item (Delete at the end of the item above).
  const caret = (block: number, end = false): Step => ({ k: 'caret', block, end });
  it.each<[string, Step[]]>([
    ['- [ ] a\n  - s', [caret(202677677), { k: 'clear' }, caret(385673702), nest(1)]],
    [
      '- a\n- b',
      [caret(1517879117), { k: 'paste', plain: null, html: '<ul><li></li></ul>' }, { k: 'list', blockType: 'taskList' }, nest(1), { k: 'type', text: 'x' }],
    ],
    ['- [ ] a\n- [x] b', [caret(259752917, true), { k: 'key', key: 'Delete' }, caret(425662041), nest(1)]],
  ])('%j: a session over an empty task item', (start, steps) => {
    expect(found(session(start, steps))).toEqual(ok(start));
  });

  // Sessions the random ones found once typing after a Source edit or a paste was checked too. A Source edit leaves
  // `- [ ] a\n  - ` (a setext heading "[ ] a" in the item): typing into the heading wrote `\[ \]`. Turn into task list on
  // a setext heading in a quote makes a task item without text, written `- [ ]` with the heading after it: typing into
  // the heading rewrote its underline (and an empty heading `# ` there was written `#` when another item was typed in).
  it.each<[string, Step[]]>([
    ['- [ ] a\n  - s', [{ k: 'src', line: 1, del: true }, caret(1, true), { k: 'type', text: 'x' }]],
    ['> Text:\n> - a', [caret(1), { k: 'src', line: 1, del: true }, { k: 'list', blockType: 'taskList' }, { k: 'type', text: 'x' }]],
  ])('%j: typing after a Source edit or Turn into task list', (start, steps) => {
    expect(found(session(start, steps))).toEqual(ok(start));
  });

  // A session the random ones found once a correction that turns an alert into a quote was counted: Turn into task list
  // on the heading "Head" before an alert, then Delete at its end, wrapped the alert into a new item.
  it.each<[string, Step[]]>([
    ['> [!TIP]\n> 1. a\n> 2. b', [caret(0, true), { k: 'list', blockType: 'taskList' }, { k: 'key', key: 'Delete' }]],
    ['> [!NOTE]\n> - a\n> - b', [caret(0, true), { k: 'list', blockType: 'bulletList' }, { k: 'key', key: 'Delete' }, { k: 'key', key: 'Delete' }]],
  ])('%j: Delete at the end of a list before an alert', (start, steps) => {
    expect(found(session(start, steps))).toEqual(ok(start));
  });

  // A session the random ones found on the Windows release checks: Delete at the end of the heading selects the alert
  // after it, so there is no textblock to clear (the step selected the whole document), and a Source edit after it.
  it.each<[string, Step[]]>([['> [!NOTE]\n> - a\n> - b', [caret(0, true), { k: 'key', key: 'Delete' }, { k: 'clear' }, { k: 'src', line: 0, del: false }]]])(
    '%j: clearing while the alert after the heading is selected',
    (start, steps) => {
      expect(found(session(start, steps))).toEqual(ok(start));
    },
  );

  // A session the random ones found: Delete twice at the end of the last item moved "Tail." into the list (`  Tail.`),
  // and a Source edit that emptied the first item ended the item, so `  Tail.` is a paragraph after the list again. Its
  // indent is the user's bytes now, which no key rewrites.
  it.each<[string, Step[]]>([
    ['- a\n- b', [caret(1342177262), tab, enter, caret(3, true), { k: 'key', key: 'Delete' }, { k: 'key', key: 'Delete' }, { k: 'src', line: 0, del: true }]],
  ])('%j: a Source edit brings the paragraph after the list back out of it', (start, steps) => {
    expect(found(session(start, steps))).toEqual(ok(start));
  });

  it('keep the bytes in sync, take back the blank lines they wrote and undo to the original bytes', () => {
    let hits = 0;
    fc.assert(
      fc.property(fc.constantFrom(...STARTS), caretArb, fc.array(stepArb, { minLength: 1, maxLength: 10 }), (start, caret, rest) => {
        const r = session(start, [caret, ...rest]);
        if (r.hit) hits++;
        expect(found(r)).toEqual(ok(start));
      }),
      // Without ED_LIST_SEED, the fixed seed of every run (scripts/vitest-deterministic.ts).
      { numRuns: RUNS, ...(SEED !== undefined ? { seed: SEED } : {}) },
    );
    // The sessions reach the state this suite is about (an empty first sub-item under an item's text) often enough.
    expect(hits).toBeGreaterThan(RUNS / 20);
  }, 900_000);
});
