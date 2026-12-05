/**
 * In-page anchors (FR-MD-07, FR-MD-10): `#x` scrolls to `x` or `user-content-x` (GitHub prefixes ids and names of
 * document content once). Headings carry `id="user-content-<slug>"`; raw HTML `<a name="x">` becomes
 * `name="user-content-x"`.
 */
export const ID_PREFIX = 'user-content-';

function cssEscape(s: string): string {
  const css = (globalThis as { CSS?: { escape?(s: string): string } }).CSS;
  return css?.escape ? css.escape(s) : s.replace(/[^\w-]/g, (c) => `\\${c}`);
}

/** Normalizes `#x`, `x`, `user-content-x` (percent-decoded) to the unprefixed anchor id. */
export function anchorId(hrefOrId: string): string {
  let id = hrefOrId.startsWith('#') ? hrefOrId.slice(1) : hrefOrId;
  try {
    id = decodeURIComponent(id);
  } catch {
    /* keep as written */
  }
  return id.startsWith(ID_PREFIX) ? id.slice(ID_PREFIX.length) : id;
}

/**
 * The ways an id can be written in the HTML: as decoded, and percent-encoded (footnote ids keep their label encoded,
 * `fn-%C3%BCber` for `[^über]`, as GitHub's do).
 */
export function anchorIdForms(id: string): readonly string[] {
  const forms = [id];
  for (const encode of [encodeURI, encodeURIComponent]) {
    try {
      const e = encode(id);
      if (!forms.includes(e)) forms.push(e);
    } catch {
      /* a lone surrogate: only as written */
    }
  }
  return forms;
}

/** The element an anchor points at inside `root`, or `null`. */
export function findAnchorTarget(root: ParentNode, hrefOrId: string): HTMLElement | null {
  const id = anchorId(hrefOrId);
  if (id === '') return null;
  for (const candidate of anchorIdForms(id).flatMap((form) => [`${ID_PREFIX}${form}`, form])) {
    const esc = cssEscape(candidate);
    const hit = root.querySelector<HTMLElement>(`[id="${esc}"]`) ?? root.querySelector<HTMLElement>(`[name="${esc}"]`);
    if (hit) return hit;
  }
  // GitHub matches heading anchors case-insensitively when the exact id is missing.
  const lower = `${ID_PREFIX}${id.toLowerCase()}`;
  for (const el of root.querySelectorAll<HTMLElement>('[id]')) if (el.id.toLowerCase() === lower) return el;
  return null;
}
