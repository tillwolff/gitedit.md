import { nameToEmoji } from 'gemoji';

/**
 * GitHub emoji shortcodes (FR-MD-02): `:tada:` → 🎉, `:+1:` → 👍. Unknown names stay literal (`:not_an_emoji:`), as on
 * GitHub. Applied to rendered text after sanitizing, never inside code, `kbd`, math or URLs. Heading anchors are
 * computed on the source text before substitution (`# Emoji :tada:` → `#emoji-tada`).
 */
const SHORTCODE = /:([a-z0-9_+-]+):/g;

const table = nameToEmoji as Readonly<Record<string, string>>;

export function emojiFor(name: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(table, name) ? table[name] : undefined;
}

/** Replaces known shortcodes in `text`; returns the input unchanged (same identity) when nothing matched. */
export function replaceEmoji(text: string): string {
  if (text.indexOf(':') === -1) return text;
  let changed = false;
  const out = text.replace(SHORTCODE, (whole, name: string) => {
    const emoji = emojiFor(name);
    if (emoji === undefined) return whole;
    changed = true;
    return emoji;
  });
  return changed ? out : text;
}
