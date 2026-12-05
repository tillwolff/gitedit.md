import type { Problem } from '@gitedit/checks';
import type { IgnoredKey } from './api';
import { sha256HexSync } from './sha256';

/**
 * "Ignore once" keys (FR-CHECK-08). Pure helpers shared by the checks worker (which drops ignored problems during a
 * run) and the main thread (which stores the keys in app data `repo/<id>/checks-ignored`).
 *
 * A key remembers the problem's text quote (and its id, for reference only). It matches a problem with the same rule,
 * page and quoted text whose context is unchanged on at least one side: editing the text right before an ignored
 * word does not bring the problem back, while the same word elsewhere on the page is still reported. The id is not
 * used for matching: it depends on the occurrence index of the quote, so a new occurrence of the same word added
 * above the ignored one would take over its id and be hidden.
 *
 * The quote is kept only as hashes ({@link quoteHash}), never as text: app data is plain JSON on disk, and the quote
 * of a `safety/secret` problem is the secret itself (with what surrounds it). A key outlives the page's text, so it
 * must not keep a copy of it.
 */

/** What a key is built from and matched against: a problem (or a stored key's fields). */
interface Quoted {
  readonly id: string;
  readonly rule: string;
  readonly page: string;
  readonly quote: Problem['quote'];
}
type QuotePart = 'exact' | 'prefix' | 'suffix';

/** A part of a quote as an ignore key keeps it: 128 bits of SHA-256 (hex) of the part, never the text. */
export function quoteHash(part: QuotePart, text: string): string {
  return sha256HexSync(`gitedit/checks-ignored\u0000${part}\u0000${text}`, 128);
}

const hashesOf = (p: Quoted) => ({
  exact: quoteHash('exact', p.quote.exact),
  prefix: quoteHash('prefix', p.quote.prefix),
  suffix: quoteHash('suffix', p.quote.suffix),
});

export function ignoredKeyOf(p: Quoted): IgnoredKey {
  const h = hashesOf(p);
  return { id: p.id, rule: p.rule, page: p.page, exactHash: h.exact, prefixHash: h.prefix, suffixHash: h.suffix };
}

const matches = (key: IgnoredKey, h: ReturnType<typeof hashesOf>) => key.exactHash === h.exact && (key.prefixHash === h.prefix || key.suffixHash === h.suffix);

/** Whether `key` covers the problem `p` (see {@link ignoredKeyOf}). */
export function matchesIgnoredKey(key: IgnoredKey, p: Quoted): boolean {
  if (key.page !== p.page || key.rule !== p.rule) return false;
  return matches(key, hashesOf(p));
}

/** A predicate over many keys (indexed by page and rule), for `CheckContext.ignored`. */
export function ignoredPredicate(keys: readonly IgnoredKey[]): (p: Quoted) => boolean {
  if (keys.length === 0) return () => false;
  const byPageRule = new Map<string, IgnoredKey[]>();
  for (const k of keys) {
    const at = `${k.page}\u0000${k.rule}`;
    const list = byPageRule.get(at);
    if (list) list.push(k);
    else byPageRule.set(at, [k]);
  }
  return (p) => {
    const list = byPageRule.get(`${p.page}\u0000${p.rule}`);
    if (!list) return false;
    const h = hashesOf(p);
    return list.some((k) => matches(k, h));
  };
}

/**
 * A stored key as app data holds it (`unknown`): a key, `null` for something else. `legacy`: an older key that kept
 * the quote as text; it comes back hashed (the caller saves the list again, so the text leaves the disk).
 */
export function storedIgnoredKey(value: unknown): { readonly key: IgnoredKey; readonly legacy: boolean } | null {
  if (!value || typeof value !== 'object') return null;
  const o = value as Record<string, unknown>;
  const str = (f: string) => typeof o[f] === 'string';
  if (!['id', 'rule', 'page'].every(str)) return null;
  const base = { id: o['id'] as string, rule: o['rule'] as string, page: o['page'] as string };
  if (['exactHash', 'prefixHash', 'suffixHash'].every(str))
    return {
      key: { ...base, exactHash: o['exactHash'] as string, prefixHash: o['prefixHash'] as string, suffixHash: o['suffixHash'] as string },
      legacy: false,
    };
  if (['exact', 'prefix', 'suffix'].every(str))
    return {
      key: ignoredKeyOf({ ...base, quote: { exact: o['exact'] as string, prefix: o['prefix'] as string, suffix: o['suffix'] as string } }),
      legacy: true,
    };
  return null;
}
