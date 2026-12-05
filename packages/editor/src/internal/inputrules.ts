import { InputRule, inputRules } from 'prosemirror-inputrules';
import type { MarkType as PMMarkType, NodeType, Schema } from 'prosemirror-model';
import { TextSelection, type EditorState, type Plugin, type Transaction } from 'prosemirror-state';
import { findWrapping } from 'prosemirror-transform';
import { BLOCK_ID_ATTR, MARK, NODE } from '@gitedit/md-bridge';

/**
 * Markdown input shortcuts (FR-EDIT-04): `# `, `- `, `1. `, `- [ ] `, `> `, ```` ``` ````, `---`, `**bold**`,
 * `` `code` ``. The created nodes carry no style attributes, so the printer writes them in the repo style whatever
 * marker the user typed (`* ` makes the repo's `-` list, FR-EDIT-03). Backspace right after a rule undoes it.
 */

function inPlainTextblock(state: EditorState, start: number): boolean {
  const $s = state.doc.resolve(start);
  const parent = $s.parent;
  if (parent.type.spec.code) return false;
  if (parent.type.spec.tableRole) return false;
  return parent.type.name === NODE.paragraph;
}

function wrappingRule(re: RegExp, type: NodeType, getAttrs: (m: RegExpMatchArray) => Record<string, unknown> | null, o: { task?: boolean } = {}): InputRule {
  return new InputRule(re, (state, match, start, end) => {
    if (!inPlainTextblock(state, start)) return null;
    const tr = state.tr.delete(start, end);
    const $start = tr.doc.resolve(start);
    const range = $start.blockRange();
    if (!range) return null;
    const wrapping = findWrapping(range, type, getAttrs(match));
    if (!wrapping) return null;
    if (o.task) {
      const task = state.schema.nodes[NODE.taskItem]!;
      for (let i = 0; i < wrapping.length; i++)
        if (wrapping[i]!.type.name === NODE.listItem) wrapping[i] = { type: task, attrs: { checked: /x/i.test(match[1] ?? '') } };
    }
    tr.wrap(range, wrapping);
    // Join with a list of the same type right above (typing "- " under a list continues it).
    const before = tr.doc.resolve(range.start).nodeBefore;
    if (before && before.type === type && before.firstChild?.type === wrapping[1]?.type) {
      const joinPos = range.start;
      try {
        tr.join(joinPos);
      } catch {
        /* not joinable */
      }
    }
    return tr;
  });
}

function headingRule(schema: Schema): InputRule {
  const heading = schema.nodes[NODE.heading]!;
  return new InputRule(/^(#{1,6})\s$/, (state, match, start, end) => {
    if (!inPlainTextblock(state, start)) return null;
    const $start = state.doc.resolve(start);
    const node = $start.parent;
    const tr = state.tr.delete(start, end);
    tr.setBlockType(start, start, heading, { [BLOCK_ID_ATTR]: node.attrs[BLOCK_ID_ATTR] ?? null, level: match[1]!.length, style: null });
    return tr;
  });
}

function taskRule(schema: Schema): InputRule {
  const task = schema.nodes[NODE.taskItem]!;
  // "[ ] " / "[x] " at the start of a list item's first paragraph turns the item into a task item.
  return new InputRule(/^\[( |x|X)?\]\s$/, (state, match, start, end) => {
    const $start = state.doc.resolve(start);
    if ($start.parent.type.name !== NODE.paragraph || $start.depth < 2) return null;
    const item = $start.node(-1);
    if (item.type.name !== NODE.listItem || $start.index(-1) !== 0) return null;
    const tr = state.tr.delete(start, end);
    tr.setNodeMarkup($start.before(-1), task, { [BLOCK_ID_ATTR]: item.attrs[BLOCK_ID_ATTR] ?? null, checked: /x/i.test(match[1] ?? '') });
    return tr;
  });
}

function codeFenceRule(schema: Schema): InputRule {
  const code = schema.nodes[NODE.codeBlock]!;
  const mermaid = schema.nodes[NODE.mermaid]!;
  return new InputRule(/^```([^\s`]*)\s$/, (state, match, start, end) => {
    if (!inPlainTextblock(state, start)) return null;
    const lang = match[1] ?? '';
    const $start = state.doc.resolve(start);
    if ($start.parent.content.size !== end - start) return null;
    const type = lang === 'mermaid' ? mermaid : code;
    const tr = state.tr.delete(start, end);
    tr.setBlockType(start, start, type, { info: lang });
    tr.setMeta(OPEN_LANGUAGE_PICKER, lang === '');
    return tr;
  });
}

/** Meta set by the ```` ``` ```` rule: the controller opens the language picker of the new block. */
export const OPEN_LANGUAGE_PICKER = 'gitedit.openLanguagePicker';

function ruleRule(schema: Schema): InputRule {
  const hr = schema.nodes[NODE.horizontalRule]!;
  const paragraph = schema.nodes[NODE.paragraph]!;
  return new InputRule(/^(?:---|\*\*\*|___)$/, (state, _m, start, end) => {
    if (!inPlainTextblock(state, start)) return null;
    const $start = state.doc.resolve(start);
    if ($start.parentOffset !== 0 || $start.parent.content.size !== end - start) return null;
    const from = $start.before();
    const to = $start.after();
    const tr: Transaction = state.tr.replaceWith(from, to, [hr.create(), paragraph.create()]);
    tr.setSelection(TextSelection.create(tr.doc, from + 2));
    return tr;
  });
}

function markRule(re: RegExp, type: PMMarkType, delimiter: string): InputRule {
  return new InputRule(re, (state, match, start, end) => {
    const $start = state.doc.resolve(start);
    if ($start.parent.type.spec.code || type.isInSet($start.marks())) return null;
    const inner = match[1]!;
    const openOffset = match[0].lastIndexOf(delimiter + inner + delimiter);
    if (openOffset < 0) return null;
    const openStart = start + openOffset;
    const innerStart = openStart + delimiter.length;
    const innerEnd = innerStart + inner.length;
    // [innerEnd, end) is the closing delimiter without the character being typed.
    const tr = state.tr;
    tr.delete(innerEnd, end);
    tr.delete(openStart, innerStart);
    tr.addMark(openStart, openStart + inner.length, type.create());
    tr.removeStoredMark(type);
    return tr;
  });
}

export function buildInputRules(schema: Schema): Plugin {
  const bullet = schema.nodes[NODE.bulletList]!;
  const ordered = schema.nodes[NODE.orderedList]!;
  const quote = schema.nodes[NODE.blockquote]!;
  return inputRules({
    rules: [
      headingRule(schema),
      wrappingRule(/^\s*[-+*]\s\[( |x|X)?\]\s$/, bullet, () => null, { task: true }),
      wrappingRule(/^\s*([-+*])\s$/, bullet, () => null),
      wrappingRule(/^(\d{1,9})[.)]\s$/, ordered, (m) => ({ start: Number(m[1]) })),
      taskRule(schema),
      wrappingRule(/^\s*>\s$/, quote, () => null),
      codeFenceRule(schema),
      ruleRule(schema),
      markRule(/(?:^|[^*\\])\*\*([^*\s](?:[^*\n]*[^*\s])?)\*\*$/, schema.marks[MARK.strong]!, '**'),
      markRule(/(?:^|[^`\\])`([^`\n]+)`$/, schema.marks[MARK.code]!, '`'),
    ],
  });
}
