/**
 * Affix conditions (`[^aeiou]y`, `.`, `[hH]aus`): one matcher per character position, matched against the start of the
 * stem (prefixes) or its end (suffixes), by code point. Like Hunspell, the stem must be at least as long as the
 * condition, `.` outside a group matches any character and every character inside a group is literal.
 */

const ANY = 0;
const ONE = 1;
const GROUP = 2;

type Matcher =
  | { readonly kind: typeof ANY }
  | { readonly kind: typeof ONE; readonly cp: number }
  | { readonly kind: typeof GROUP; readonly set: ReadonlySet<number>; readonly neg: boolean };

/** A compiled condition; `null` means "no condition" (the `.` condition). */
export type Condition = readonly Matcher[] | null;

export function parseCondition(source: string | undefined): Condition {
  if (source === undefined || source === '' || source === '.') return null;
  const cps = Array.from(source, (c) => c.codePointAt(0)!);
  const out: Matcher[] = [];
  let i = 0;
  while (i < cps.length) {
    const cp = cps[i]!;
    if (cp === 0x5b /* [ */) {
      let j = i + 1;
      let neg = false;
      if (cps[j] === 0x5e /* ^ */) {
        neg = true;
        j++;
      }
      const set = new Set<number>();
      while (j < cps.length && cps[j] !== 0x5d /* ] */) set.add(cps[j++]!);
      out.push({ kind: GROUP, set, neg });
      i = j + 1;
    } else if (cp === 0x2e /* . */) {
      out.push({ kind: ANY });
      i++;
    } else {
      out.push({ kind: ONE, cp });
      i++;
    }
  }
  return out;
}

function matches(m: Matcher, cp: number): boolean {
  switch (m.kind) {
    case ANY:
      return true;
    case ONE:
      return m.cp === cp;
    default:
      return m.set.has(cp) !== m.neg;
  }
}

/** Does the start of `s` satisfy the (prefix) condition? */
export function testPrefixCondition(cond: Condition, s: string): boolean {
  if (cond === null) return true;
  let pos = 0;
  for (const m of cond) {
    if (pos >= s.length) return false;
    let cp = s.charCodeAt(pos++);
    if (cp >= 0xd800 && cp <= 0xdbff && pos < s.length) {
      const lo = s.charCodeAt(pos);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cp = (cp - 0xd800) * 0x400 + (lo - 0xdc00) + 0x10000;
        pos++;
      }
    }
    if (!matches(m, cp)) return false;
  }
  return true;
}

/** Does the end of `s` satisfy the (suffix) condition? */
export function testSuffixCondition(cond: Condition, s: string): boolean {
  if (cond === null) return true;
  let pos = s.length;
  for (let k = cond.length - 1; k >= 0; k--) {
    if (pos <= 0) return false;
    let cp = s.charCodeAt(--pos);
    if (cp >= 0xdc00 && cp <= 0xdfff && pos > 0) {
      const hi = s.charCodeAt(pos - 1);
      if (hi >= 0xd800 && hi <= 0xdbff) {
        cp = (hi - 0xd800) * 0x400 + (cp - 0xdc00) + 0x10000;
        pos--;
      }
    }
    if (!matches(cond[k]!, cp)) return false;
  }
  return true;
}
