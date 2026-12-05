import type { Extension as FromMarkdownExtension, CompileContext, Handle } from 'mdast-util-from-markdown';
import type { Nodes, Parent, Text } from 'mdast';
import type { Token } from 'micromark-util-types';

/**
 * Guards for `mdast-util-gfm-task-list-item` (registered after `gfmFromMarkdown()`, so its handlers win).
 *
 * micromark marks the first paragraph after an *empty* list item (`-\n[ ] task`) as "first content of a list
 * item" although the item already ended, so `[ ]` is tokenized as a task check outside any list item. Upstream
 * then asserts in development builds (`parse()` must never throw) and, in production, sets `checked` on the
 * parent (the root) and silently drops the `[ ]` text. GitHub renders that line as the paragraph `[ ] task`.
 *
 * Here a check only counts when its paragraph is the first child of a list item; otherwise the check's source
 * becomes text again (merged with the following text by mdast-util-from-markdown's data handler).
 */
export function taskListGuardFromMarkdown(): FromMarkdownExtension {
  return {
    exit: {
      taskListCheckValueChecked: exitCheckValue,
      taskListCheckValueUnchecked: exitCheckValue,
      taskListCheck: exitCheck,
    },
  };
}

/** The check belongs to the list item that directly holds the paragraph on top of the stack, as its first child. */
function owningListItem(ctx: CompileContext): (Parent & { checked?: boolean | null }) | null {
  const paragraph = ctx.stack[ctx.stack.length - 1];
  const parent = ctx.stack[ctx.stack.length - 2] as Nodes | undefined;
  if (!paragraph || paragraph.type !== 'paragraph' || !parent || parent.type !== 'listItem') return null;
  return parent.children[0] === paragraph ? parent : null;
}

const exitCheckValue: Handle = function (this: CompileContext, token: Token) {
  const item = owningListItem(this);
  if (item) item.checked = (token.type as string) === 'taskListCheckValueChecked';
};

const exitCheck: Handle = function (this: CompileContext, token: Token) {
  if (owningListItem(this)) return;
  const paragraph = this.stack[this.stack.length - 1] as Parent | undefined;
  if (!paragraph || !('children' in paragraph)) return;
  const node: Text = {
    type: 'text',
    value: this.sliceSerialize(token),
    position: {
      start: { line: token.start.line, column: token.start.column, offset: token.start.offset },
      end: { line: token.end.line, column: token.end.column, offset: token.end.offset },
    },
  };
  paragraph.children.push(node as Parent['children'][number]);
};
