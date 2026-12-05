import type { SlashItem } from './types';

/** Slash menu items in design order (Edit.md §4.3). Output always follows the repo style (FR-EDIT-03). */
export const SLASH_ITEMS: readonly SlashItem[] = [
  { id: 'h1', group: 'Text', label: 'Heading 1', hint: '#', icon: { kind: 'glyph', text: 'H1' } },
  { id: 'h2', group: 'Text', label: 'Heading 2', hint: '##', icon: { kind: 'glyph', text: 'H2' } },
  { id: 'h3', group: 'Text', label: 'Heading 3', hint: '###', icon: { kind: 'glyph', text: 'H3' } },
  { id: 'bullet', group: 'Text', label: 'Bulleted list', hint: '-', icon: { kind: 'icon', name: 'list-bullets' } },
  { id: 'ordered', group: 'Text', label: 'Numbered list', hint: '1.', icon: { kind: 'glyph', text: '1.', mono: true } },
  { id: 'task', group: 'Text', label: 'Task list', hint: '- [ ]', icon: { kind: 'icon', name: 'checkbox-checked' } },
  { id: 'quote', group: 'Text', label: 'Quote', hint: '>', icon: { kind: 'icon', name: 'quote' } },
  { id: 'divider', group: 'Text', label: 'Divider', hint: '---', icon: { kind: 'icon', name: 'minus' } },
  { id: 'table', group: 'Insert', label: 'Table', hint: '| |', icon: { kind: 'icon', name: 'table' } },
  { id: 'code', group: 'Insert', label: 'Code block', hint: '```', icon: { kind: 'icon', name: 'code' } },
  { id: 'alert', group: 'Insert', label: 'Alert', hint: '> [!NOTE]', icon: { kind: 'icon', name: 'alert-triangle' } },
  { id: 'details', group: 'Insert', label: 'Details', hint: '<details>', icon: { kind: 'icon', name: 'chevron-right' } },
  { id: 'mermaid', group: 'Insert', label: 'Mermaid diagram', hint: '```mermaid', icon: { kind: 'icon', name: 'flow' } },
  { id: 'math', group: 'Insert', label: 'Math', hint: '$$', icon: { kind: 'icon', name: 'sigma' } },
  {
    id: 'image',
    group: 'Insert',
    label: 'Image or file',
    hint: 'paste · drop',
    icon: { kind: 'icon', name: 'image' },
    keywords: ['picture', 'attachment', 'upload'],
  },
  { id: 'drawio', group: 'Insert', label: 'draw.io diagram', hint: '.drawio.png', icon: { kind: 'icon', name: 'shapes' }, keywords: ['diagram'] },
];

/** Case-insensitive filter over label and keywords; prefix matches first, then contains. Group order is kept. */
export function filterSlashItems(query: string, items: readonly SlashItem[] = SLASH_ITEMS): SlashItem[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...items];
  const score = (i: SlashItem) => {
    const words = [i.label.toLowerCase(), ...(i.keywords ?? [])];
    if (words.some((w) => w.startsWith(q) || w.split(/\s+/).some((p) => p.startsWith(q)))) return 2;
    if (words.some((w) => w.includes(q))) return 1;
    return 0;
  };
  const scored = items.map((item, index) => ({ item, index, s: score(item) })).filter((x) => x.s > 0);
  return scored.sort((a, b) => b.s - a.s || a.index - b.index).map((x) => x.item);
}

/** Markdown input shortcuts converted while typing (FR-EDIT-04). The output uses the repo style. */
export const INPUT_RULES: readonly { readonly trigger: string; readonly result: string }[] = [
  { trigger: '# ', result: 'heading (levels 1-6 by count)' },
  { trigger: '- ', result: 'bullet list' },
  { trigger: '1. ', result: 'ordered list' },
  { trigger: '- [ ] ', result: 'task list' },
  { trigger: '> ', result: 'blockquote' },
  { trigger: '```', result: 'code block (language picker opens)' },
  { trigger: '---', result: 'thematic break' },
  { trigger: '**bold**', result: 'strong mark' },
  { trigger: '`code`', result: 'inline code mark' },
];
