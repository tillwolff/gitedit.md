/** Joins class names, skipping falsy parts. */
export function cx(...parts: readonly (string | false | null | undefined | 0)[]): string {
  let out = '';
  for (const p of parts) if (p) out = out ? `${out} ${p}` : p;
  return out;
}

/** The typographic minus (U+2212) the boards use for removed counts ("−3"). */
export const MINUS = '−';
