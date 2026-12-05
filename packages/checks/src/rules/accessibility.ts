import type { Nodes } from 'mdast';
import { decodeCharacterReferences, plainText, type LinkRef } from '@gitedit/markdown';
import { hrefOfRaw } from '@gitedit/workspace';
import type { Finding, PageContext } from './page';
import { basenameOf, DEFAULT_ACTIONS, stemOf } from './util';

/**
 * Accessibility rules (FR-CHECK-17, FR-AI-05): images need alt text that describes them; link text must say where
 * a link goes. English and German wordings are recognized.
 */

/** Alt texts that describe nothing (compared lower-cased, without trailing punctuation). */
const GENERIC_ALT = new Set([
  'image',
  'img',
  'picture',
  'photo',
  'screenshot',
  'screen shot',
  'icon',
  'graphic',
  'diagram',
  'figure',
  'alt',
  'alt text',
  'bild',
  'grafik',
  'abbildung',
  'foto',
  'bildschirmfoto',
  'symbol',
]);

/** Link texts that do not say where the link goes (compared lower-cased, without trailing punctuation). */
const VAGUE_LINK_TEXT = new Set([
  'click here',
  'click',
  'here',
  'link',
  'this link',
  'read more',
  'more',
  'learn more',
  'hier',
  'hier klicken',
  'klicken sie hier',
  'klick hier',
  'mehr',
  'weiterlesen',
  'mehr lesen',
  'mehr erfahren',
  'dieser link',
  'diesen link',
]);

const normalize = (s: string) =>
  s
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.:!…»>›→]+$/u, '')
    .trim()
    .toLowerCase();

/** `true` when the alt text is the image's file name (with or without extension). */
function isFileName(alt: string, src: string | null): boolean {
  if (!src) return false;
  const path = src.split(/[?#]/)[0]!;
  let base: string;
  try {
    base = decodeURIComponent(basenameOf(path));
  } catch {
    base = basenameOf(path);
  }
  const a = alt.trim().toLowerCase();
  return a !== '' && (a === base.toLowerCase() || a === stemOf(base).toLowerCase());
}

const ALT_RE = /\salt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/i;

export function checkAccessibility(pc: PageContext): Finding[] {
  const out: Finding[] = [];
  const map = pc.sourceMap;
  if (pc.enabled('a11y/image-alt')) {
    for (const l of map.links) {
      if (!l.image) continue;
      let alt: string | null;
      let src: string | null = null;
      if (l.kind === 'html') {
        if (l.htmlAttribute !== 'src') continue;
        const tag = pc.text.slice(l.range.from, l.range.to);
        if (!/^<img\b/i.test(tag)) continue;
        const m = ALT_RE.exec(tag);
        // `alt=""` (or a bare `alt`) in HTML marks a decorative image on purpose.
        if (!m && /\salt(?=[\s/>])/i.test(tag)) continue;
        alt = m ? decodeCharacterReferences(m[1] ?? m[2] ?? m[3] ?? '') : null;
        if (alt !== null && alt === '') continue;
        src = l.decodedDest ?? l.dest;
      } else {
        alt = l.textRange ? pc.text.slice(l.textRange.from, l.textRange.to) : '';
        src = l.dest !== null ? hrefOfRaw(l.dest, false) : destOfReference(pc, l);
        alt = decodeCharacterReferences(alt.replace(/\\([!-/:-@[-`{-~])/g, '$1'));
      }
      if (alt === null || alt.trim() === '') {
        out.push({ rule: 'a11y/image-alt', ...l.range, message: 'This image has no alt text, so screen readers can’t describe it.', actions: DEFAULT_ACTIONS });
        continue;
      }
      const shown = alt.replace(/\s+/g, ' ').trim();
      if (GENERIC_ALT.has(normalize(alt)) || isFileName(alt, src)) {
        out.push({
          rule: 'a11y/image-alt',
          ...l.range,
          message: `The alt text “${shown}” doesn’t describe the image.`,
          actions: DEFAULT_ACTIONS,
          demote: true,
        });
      }
    }
  }
  if (pc.enabled('a11y/link-text')) {
    const visit = (n: Nodes): void => {
      if (n.type === 'link' || n.type === 'linkReference') {
        const from = n.position?.start.offset;
        const to = n.position?.end.offset;
        // Only bracketed links have link text (`<https://…>` and bare URLs show the address).
        if (from !== undefined && to !== undefined && pc.text[from] === '[') {
          const hasImage = n.children.some((c) => c.type === 'image' || c.type === 'imageReference');
          const text = plainText(n.children as Nodes[], { imageAlt: false });
          if (!hasImage && VAGUE_LINK_TEXT.has(normalize(text))) {
            out.push({
              rule: 'a11y/link-text',
              from,
              to,
              message: `The link text “${text.replace(/\s+/g, ' ').trim()}” doesn’t say where the link goes.`,
              actions: DEFAULT_ACTIONS,
            });
          }
        }
        return;
      }
      if (n.type === 'code' || n.type === 'html' || n.type === 'yaml') return;
      if ('children' in n) for (const c of n.children as Nodes[]) visit(c);
    };
    visit(pc.doc.mdast);
  }
  return out;
}

function destOfReference(pc: PageContext, l: LinkRef): string | null {
  const d = pc.sourceMap.definitions.find((x) => x.normalizedLabel === l.label);
  return d ? hrefOfRaw(d.dest, false) : null;
}
