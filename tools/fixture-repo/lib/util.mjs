// Small helpers shared by the fixture generator. No dependencies beyond node: builtins.

/** Three backticks, for code fences inside `md` templates. */
export const F = '```';

/**
 * Tagged template for Markdown content.
 * - Uses the raw strings, so backslashes (TeX) are kept as written.
 * - `\`` becomes a backtick, so inline code can be written inside the template.
 * - Removes the common indentation and the first and last blank line, and ends with one "\n".
 * Interpolated values must be single-line (dedent runs after interpolation).
 */
export function md(strings, ...vals) {
  let out = strings.raw[0];
  for (let i = 0; i < vals.length; i += 1) out += String(vals[i]) + strings.raw[i + 1];
  out = out.replace(/\\`/g, '`');
  let ls = out.split('\n');
  if (ls.length && ls[0].trim() === '') ls.shift();
  if (ls.length && ls[ls.length - 1].trim() === '') ls.pop();
  const indents = ls.filter((l) => l.trim() !== '').map((l) => /^ */.exec(l)[0].length);
  const cut = indents.length ? Math.min(...indents) : 0;
  ls = ls.map((l) => (l.trim() === '' ? '' : l.slice(cut)));
  return ls.join('\n') + '\n';
}

/** Join lines with "\n" and end with a final newline. */
export function lines(arr) {
  return arr.join('\n') + '\n';
}

/**
 * Encode text to file bytes.
 * @param {string} s text with "\n" line endings
 * @param {{eol?: 'lf'|'crlf', bom?: boolean, finalNewline?: boolean}} [o]
 */
export function encodeText(s, o = {}) {
  let t = s;
  if (o.finalNewline === false) t = t.replace(/\n+$/, '');
  if (o.eol === 'crlf') t = t.replace(/\n/g, '\r\n');
  const body = Buffer.from(t, 'utf8');
  return o.bom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body;
}

/**
 * A point in time for author/committer/tagger lines.
 * @param {string} local local wall time "YYYY-MM-DDTHH:MM"
 * @param {string} tz offset "+0200"
 */
export function at(local, tz) {
  const sign = tz[0] === '-' ? -1 : 1;
  const mins = sign * (Number(tz.slice(1, 3)) * 60 + Number(tz.slice(3, 5)));
  const utcMs = Date.parse(`${local}:00Z`) - mins * 60000;
  if (Number.isNaN(utcMs)) throw new Error(`bad time ${local}`);
  return {
    epoch: Math.floor(utcMs / 1000),
    tz,
    iso: `${local}:00${tz.slice(0, 3)}:${tz.slice(3)}`,
    /** value for GIT_AUTHOR_DATE / GIT_COMMITTER_DATE */
    git: `${Math.floor(utcMs / 1000)} ${tz}`,
  };
}

/** Deterministic PRNG (mulberry32). Returns a function giving floats in [0, 1). */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** GitHub-style heading slug (lowercase, drop punctuation, spaces to hyphens), unique per page. */
export function githubSlug(text, used) {
  let base = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
    .replace(/\s/g, '-');
  let slug = base;
  if (used) {
    let n = 0;
    while (used.has(slug)) {
      n += 1;
      slug = `${base}-${n}`;
    }
    used.add(slug);
  }
  return slug;
}

/** Plain-text of a heading: strip emphasis, code and link syntax (enough for our content). */
export function headingText(raw) {
  return raw
    .replace(/\s+#+\s*$/, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]/g, '')
    .trim();
}

export const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

export function posix(p) {
  return p.split('\\').join('/');
}
