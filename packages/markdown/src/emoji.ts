import type { Nodes, Parent, Root, Text } from 'mdast';
import type { ParsedDocument, Range } from './types';

/**
 * Emoji shortcodes (FR-MD-02): `:tada:` → 🎉, like GitHub. This is an analysis/transform helper, never part of
 * `parse()` output: heading slugs and the printer work on the source text (`:tada:`), only rendering substitutes.
 *
 * The table is injected (`EmojiLookup`), normally gemoji's `nameToEmoji` (render owns the `gemoji` dependency):
 * `findEmojiShortcodes(doc, nameToEmoji)`. Names are case-sensitive (`:TADA:` stays text), unknown names stay
 * text (`:not_an_emoji:`). Only text nodes are scanned: code, math, HTML and URLs never change.
 */
export type EmojiLookup = ReadonlyMap<string, string> | Readonly<Record<string, string>> | ((name: string) => string | undefined);

export interface EmojiMatch {
  /** Shortcode name without colons, e.g. `+1`. */
  readonly name: string;
  readonly emoji: string;
  /** Range of `:name:` (relative to the scanned string, or absolute for {@link findEmojiShortcodes}). */
  readonly range: Range;
}

const SHORTCODE_RE = /:([a-z0-9_+-]+):/g;

function lookupFn(lookup: EmojiLookup): (name: string) => string | undefined {
  if (typeof lookup === 'function') return lookup;
  if (lookup instanceof Map) return (name) => lookup.get(name);
  const record = lookup as Readonly<Record<string, string>>;
  return (name) => (Object.prototype.hasOwnProperty.call(record, name) ? record[name] : undefined);
}

/** Shortcodes in a plain string (offsets relative to `value`). */
export function scanEmojiShortcodes(value: string, lookup: EmojiLookup): EmojiMatch[] {
  if (value.indexOf(':') < 0) return [];
  const get = lookupFn(lookup);
  const out: EmojiMatch[] = [];
  SHORTCODE_RE.lastIndex = 0;
  for (let m = SHORTCODE_RE.exec(value); m; m = SHORTCODE_RE.exec(value)) {
    const emoji = get(m[1]!);
    if (emoji === undefined) {
      // `:a:b:` — the closing colon may open the next shortcode.
      SHORTCODE_RE.lastIndex = m.index + m[0].length - 1;
      continue;
    }
    out.push({ name: m[1]!, emoji, range: { from: m.index, to: m.index + m[0].length } });
  }
  return out;
}

/** `value` with known shortcodes replaced by their emoji. */
export function replaceEmojiShortcodes(value: string, lookup: EmojiLookup): string {
  const matches = scanEmojiShortcodes(value, lookup);
  if (matches.length === 0) return value;
  let out = '';
  let pos = 0;
  for (const m of matches) {
    out += value.slice(pos, m.range.from) + m.emoji;
    pos = m.range.to;
  }
  return out + value.slice(pos);
}

/**
 * Shortcodes in the text nodes of a parsed document, with absolute source ranges. A text node whose source differs
 * from its value (escapes, entities, container prefixes) is matched by searching the source in order.
 */
export function findEmojiShortcodes(doc: ParsedDocument, lookup: EmojiLookup): EmojiMatch[] {
  const out: EmojiMatch[] = [];
  const visit = (node: Nodes): void => {
    if (node.type === 'text') {
      const from = node.position?.start.offset;
      const to = node.position?.end.offset;
      const found = scanEmojiShortcodes(node.value, lookup);
      if (found.length === 0 || from === undefined || to === undefined) return;
      const source = doc.text.slice(from, to);
      if (source === node.value) {
        for (const m of found) out.push({ ...m, range: { from: from + m.range.from, to: from + m.range.to } });
        return;
      }
      let cursor = 0;
      for (const m of found) {
        const code = `:${m.name}:`;
        const at = source.indexOf(code, cursor);
        if (at < 0) continue;
        out.push({ ...m, range: { from: from + at, to: from + at + code.length } });
        cursor = at + code.length;
      }
      return;
    }
    if ('children' in node) for (const c of node.children as Nodes[]) visit(c);
  };
  visit(doc.mdast);
  return out;
}

/**
 * Copy of `tree` with shortcodes substituted in text nodes (positions kept; untouched subtrees are shared, the
 * input is not mutated). Use on a parse you do not cache, or before converting to hast.
 */
export function transformEmoji(tree: Root, lookup: EmojiLookup): Root {
  const get = lookupFn(lookup);
  const map = (node: Nodes): Nodes => {
    if (node.type === 'text') {
      const value = replaceEmojiShortcodes(node.value, get);
      return value === node.value ? node : ({ ...node, value } as Text);
    }
    if (!('children' in node)) return node;
    const children = node.children as Nodes[];
    let changed = false;
    const next = children.map((c) => {
      const m = map(c);
      if (m !== c) changed = true;
      return m;
    });
    return changed ? ({ ...(node as Parent), children: next } as Nodes) : node;
  };
  return map(tree) as Root;
}
