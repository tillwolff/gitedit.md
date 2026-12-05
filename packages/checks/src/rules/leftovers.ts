import type { Nodes } from 'mdast';
import { runSourceRange } from '../prose';
import type { Finding, PageContext } from './page';
import { DEFAULT_ACTIONS } from './util';

/**
 * Leftover rules (FR-CHECK-18): TODO/FIXME/XXX markers (in prose and HTML comments, never in code) and placeholder
 * text ("Lorem ipsum", "TBD", "xxx", headings like "TODO: write intro"). A section heading that is just "TODO" (a
 * README's TODO checklist) and the word used as a noun ("a TODO checklist", "see TODO") are not leftovers.
 */

const B = '(?<![\\p{L}\\p{N}_])';
const E = '(?![\\p{L}\\p{N}_])';
const TODO_RE = new RegExp(`${B}(TODO|FIXME|XXX)${E}`, 'gu');
const LOREM_RE = new RegExp(`${B}lorem\\s+ipsum${E}`, 'giu');
const TBD_RE = new RegExp(`${B}TBD${E}`, 'gu');
const XXX_RE = new RegExp(`${B}[xX]{3,}${E}`, 'gu');
/** A placeholder heading: a marker in capitals that is the whole heading or ends with a colon ("TODO: write intro",
 *  "TBD"), or the marker in any letter case before a colon ("Todo: Einleitung"). Not a heading that only starts with
 *  the word ("Todo app tutorial", "Fixme bot"). */
const TODO_HEADING = /^\s*(?:TODO|FIXME|TBD)\s*(?::|$)/;
const TODO_HEADING_COLON = /^\s*(?:todo|fixme|tbd)\s*:/i;
/** A section named after the TODO list it holds ("## TODO", "## To-dos"): neither a placeholder nor a marker. */
const TODO_SECTION = /^\s*(?:to[- ]?dos?|todo list)\s*$/i;
/** "a TODO checklist", "the FIXME comments", "see TODO": the word as a noun, talking about markers, not a marker. */
const NOUN_BEFORE =
  /(?:^|[^\p{L}])(?:a|an|the|this|that|these|those|each|every|any|no|one|our|its|his|her|their|my|your|see|ein|eine|einen|einem|einer|der|die|das|den|dem|des|kein|keine|siehe)\s+$/iu;
const NOUN_AFTER =
  /^\s+(?:list|lists|checklist|checklists|item|items|comment|comments|marker|markers|section|sections|entry|entries|note|notes|liste|listen|kommentar|kommentare|eintrag|einträge)(?![\p{L}\p{N}])/iu;

/** `true` when the TODO/FIXME/XXX at `[from, to)` of `text` is the word used as a noun rather than a marker. */
function nounUse(text: string, from: number, to: number): boolean {
  return NOUN_BEFORE.test(text.slice(Math.max(0, from - 12), from)) || NOUN_AFTER.test(text.slice(to, to + 16));
}

function matches(re: RegExp, text: string): RegExpExecArray[] {
  const out: RegExpExecArray[] = [];
  re.lastIndex = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) out.push(m);
  return out;
}

export function checkLeftovers(pc: PageContext): Finding[] {
  const wantTodo = pc.enabled('leftovers/todo');
  const wantPlaceholder = pc.enabled('leftovers/placeholder');
  if (!wantTodo && !wantPlaceholder) return [];
  const out: Finding[] = [];
  for (const block of pc.allProse) {
    const headingText = block.kind === 'heading' ? block.runs.map((r) => r.text).join(' ') : '';
    if (TODO_SECTION.test(headingText)) continue;
    const isPlaceholderHeading = block.kind === 'heading' && (TODO_HEADING.test(headingText) || TODO_HEADING_COLON.test(headingText));
    if (isPlaceholderHeading) {
      if (wantPlaceholder)
        out.push({ rule: 'leftovers/placeholder', ...block.range, message: 'This heading is still a placeholder.', actions: DEFAULT_ACTIONS });
      continue;
    }
    for (const run of block.runs) {
      if (wantTodo) {
        for (const m of matches(TODO_RE, run.text)) {
          if (nounUse(run.text, m.index, m.index + m[0].length)) continue;
          out.push({
            rule: 'leftovers/todo',
            ...runSourceRange(run, m.index, m.index + m[0].length),
            message: `A “${m[0]}” marker is still in the text.`,
            actions: DEFAULT_ACTIONS,
          });
        }
      }
      if (!wantPlaceholder) continue;
      for (const m of matches(LOREM_RE, run.text)) {
        out.push({
          rule: 'leftovers/placeholder',
          ...runSourceRange(run, m.index, m.index + m[0].length),
          message: '“Lorem ipsum” is placeholder text.',
          actions: DEFAULT_ACTIONS,
        });
      }
      for (const m of matches(TBD_RE, run.text)) {
        out.push({
          rule: 'leftovers/placeholder',
          ...runSourceRange(run, m.index, m.index + m[0].length),
          message: '“TBD” is placeholder text.',
          actions: DEFAULT_ACTIONS,
        });
      }
      for (const m of matches(XXX_RE, run.text)) {
        if (m[0] === 'XXX') continue; // the TODO-style marker
        out.push({
          rule: 'leftovers/placeholder',
          ...runSourceRange(run, m.index, m.index + m[0].length),
          message: `“${m[0]}” looks like placeholder text.`,
          actions: DEFAULT_ACTIONS,
        });
      }
    }
  }
  // TODO markers in HTML comments (`<!-- TODO: … -->`) are leftovers too.
  if (wantTodo) {
    const visit = (n: Nodes): void => {
      if (n.type === 'html') {
        const from = n.position?.start.offset;
        const to = n.position?.end.offset;
        if (from === undefined || to === undefined || !n.value.includes('<!--')) return;
        // The source, not `value`: inside containers the value lacks the `> ` prefixes, so offsets would drift.
        const source = pc.text.slice(from, to);
        const commentRe = /<!--([\s\S]*?)(?:-->|$)/g;
        for (let c = commentRe.exec(source); c; c = commentRe.exec(source)) {
          if (/^\s*gitedit-ignore/.test(c[1]!)) continue;
          const base = from + c.index + 4;
          for (const m of matches(TODO_RE, c[1]!)) {
            out.push({
              rule: 'leftovers/todo',
              from: base + m.index,
              to: base + m.index + m[0].length,
              message: `A “${m[0]}” marker is still in a comment.`,
              actions: DEFAULT_ACTIONS,
            });
          }
          if (c[0].length === 0) break;
        }
        return;
      }
      if (n.type === 'code' || n.type === 'inlineCode' || n.type === 'math' || n.type === 'inlineMath' || n.type === 'yaml') return;
      if ('children' in n) for (const c of n.children as Nodes[]) visit(c);
    };
    visit(pc.doc.mdast);
  }
  return out;
}
