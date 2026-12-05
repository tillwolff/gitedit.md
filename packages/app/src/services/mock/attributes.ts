import { conflictMarkerSize } from '@gitedit/git';

/**
 * The `conflict-marker-size` of repository files from the repository's `.gitattributes` files, for the mock services
 * and the tests' memory host: what the desktop host asks git for (`Repo.conflictMarkerSizes`, FR-GIT-07), on the
 * subset of git's rules the mock repositories use.
 *
 * - `.gitattributes` in the root and in every folder above a file; a deeper file and, in a file, a later line win.
 * - Patterns as in `.gitignore`: without a slash the name at any depth below the file's folder, else the path from that
 *   folder (a leading `/` only anchors); `*`, `?`, `**` and `[...]`; a pattern ending in `/` matches no file.
 * - The attribute set (`conflict-marker-size`), unset (`-conflict-marker-size`), given a value or reset to unspecified
 *   (`!conflict-marker-size`); its value counts as git counts it (`conflictMarkerSize`).
 *
 * Not read: macros (`[attr]`), quoted patterns, `$GIT_DIR/info/attributes`, `core.attributesFile`. Files without the
 * attribute are left out, as the host leaves them out.
 */
export function conflictMarkerSizesFromAttributes(paths: readonly string[], read: (path: string) => string | null): Map<string, number> {
  const rules = new Map<string, readonly AttributeRule[]>();
  const rulesOf = (folder: string) => {
    let r = rules.get(folder);
    if (!r) rules.set(folder, (r = parseAttributes(read(folder === '' ? ATTRIBUTES_FILE : `${folder}/${ATTRIBUTES_FILE}`) ?? '')));
    return r;
  };
  const out = new Map<string, number>();
  for (const path of paths) {
    let value: string | null = null;
    for (const folder of foldersOf(path)) {
      const rel = folder === '' ? path : path.slice(folder.length + 1);
      const name = rel.slice(rel.lastIndexOf('/') + 1);
      for (const rule of rulesOf(folder)) if (rule.re.test(rule.basename ? name : rel)) value = rule.value;
    }
    const size = value === null ? null : conflictMarkerSize(value);
    if (size !== null) out.set(path, size);
  }
  return out;
}

/** The `.gitattributes` files that apply to `paths` (to read them before {@link conflictMarkerSizesFromAttributes}). */
export function attributesFilesOf(paths: readonly string[]): string[] {
  const out = new Set<string>();
  for (const p of paths) for (const folder of foldersOf(p)) out.add(folder === '' ? ATTRIBUTES_FILE : `${folder}/${ATTRIBUTES_FILE}`);
  return [...out];
}

const ATTRIBUTES_FILE = '.gitattributes';
const ATTRIBUTE = 'conflict-marker-size';

interface AttributeRule {
  readonly re: RegExp;
  /** The pattern has no slash: it matches the file's name. */
  readonly basename: boolean;
  /** `set`, `unset`, `unspecified` or the value, as `git check-attr` prints it. */
  readonly value: string;
}

/** The root (`''`) and every folder above `path`, outermost first. */
function foldersOf(path: string): string[] {
  const out = [''];
  for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) out.push(path.slice(0, i));
  return out;
}

function parseAttributes(text: string): AttributeRule[] {
  const out: AttributeRule[] = [];
  for (const line of text.split('\n')) {
    const [pattern, ...attrs] = line.trim().split(/[ \t]+/);
    if (!pattern || pattern.startsWith('#') || pattern.startsWith('[attr]') || pattern.startsWith('!') || pattern.endsWith('/')) continue;
    let value: string | null = null;
    for (const a of attrs) {
      if (a === ATTRIBUTE) value = 'set';
      else if (a === `-${ATTRIBUTE}`) value = 'unset';
      else if (a === `!${ATTRIBUTE}`) value = 'unspecified';
      else if (a.startsWith(`${ATTRIBUTE}=`)) value = a.slice(ATTRIBUTE.length + 1);
    }
    if (value !== null) out.push({ re: patternRegExp(pattern.replace(/^\//, '')), basename: !pattern.includes('/'), value });
  }
  return out;
}

/** A `.gitignore`-style pattern (WM_PATHNAME: `*` and `?` stop at `/`; `**` between slashes crosses them). */
function patternRegExp(p: string): RegExp {
  let src = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!;
    if (c === '*') {
      const double = p[i + 1] === '*' && (i === 0 || p[i - 1] === '/') && (i + 2 === p.length || p[i + 2] === '/');
      if (double && i + 2 === p.length) {
        src += '.*';
        i++;
      } else if (double) {
        src += '(?:.*/)?';
        i += 2;
      } else {
        src += '[^/]*';
        while (p[i + 1] === '*') i++;
      }
    } else if (c === '?') src += '[^/]';
    else if (c === '[' && p.indexOf(']', i + 2) > 0) {
      const end = p.indexOf(']', i + 2);
      const body = p.slice(i + 1, end);
      const negated = body[0] === '!' || body[0] === '^';
      src += `(?!/)[${negated ? '^' : ''}${(negated ? body.slice(1) : body).replace(/[\\\]^]/g, '\\$&')}]`;
      i = end;
    } else if (c === '\\' && i + 1 < p.length) src += escapeRegExp(p[++i]!);
    else src += escapeRegExp(c);
  }
  return new RegExp(`^${src}$`);
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
