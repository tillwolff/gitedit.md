import { throwIfAborted } from '@gitedit/platform';
import { buildSourceMap, parse, type ParsedDocument } from '@gitedit/markdown';
import { hrefOfRaw, isExternalHref } from '@gitedit/workspace';
import { quoteAt } from './anchor';
import { effectiveSeverity, isIgnoredPage, ruleInfo, type ChecksConfig } from './config';
import type { CheckContext, PageInput } from './context';
import type { GrammarInput } from './grammar';
import { findIgnoreRegions, regionCovers, type IgnoreRegion } from './ignore';
import { extractProse } from './prose';
import { pageGrammar } from './rules/grammar';
import { PageContext, runRules, type Finding } from './rules/index';
import { domainIgnored, externalKey, literalUrl } from './rules/links';
import { conflictRegions } from './rules/safety';
import type { Problem, Severity } from './types';

/**
 * Running checks on one page (CONTRACTS 3.5, FR-CHECK-01..03). Pure and synchronous: the checks worker reads the
 * pages and calls {@link checkPage} per page; the mock services call it in-thread.
 */
export type { CheckContext, ExternalLinkResult, PageInput, SpellingDictionary, SpellingEngine } from './context';

/** 53-bit string hash (cyrb53), as 14 hex digits. Deterministic across runs and platforms. */
export function hash53(s: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const n = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return n.toString(16).padStart(14, '0');
}

/** Problem id: hash of rule, page, quoted text and the occurrence index of that quote for the rule on the page. */
export function problemId(rule: string, page: string, exact: string, occurrence: number): string {
  return `p${hash53(`${rule}\u0000${page}\u0000${exact}\u0000${occurrence}`)}`;
}

const demote = (s: Severity): Severity => (s === 'error' ? 'warning' : 'info');

function covered(regions: readonly IgnoreRegion[], f: Finding, category: string): boolean {
  return regions.some((r) => f.from >= r.range.from && f.from < r.range.to && regionCovers(r, f.rule, category));
}

/** Front matter data when the page opts out of every check (`checks: false`). */
function optedOut(doc: ParsedDocument): boolean {
  return doc.frontMatter?.data?.['checks'] === false;
}

/**
 * All problems of one page, sorted by (from, rule, to), with deterministic ids. Pages matching `ignore` globs and
 * pages with `checks: false` in their front matter give `[]`. Throws `CANCELLED` when `signal` aborts.
 */
export function checkPage(page: PageInput, ctx: CheckContext, signal?: AbortSignal): Problem[] {
  throwIfAborted(signal);
  if (isIgnoredPage(ctx.config, page.path)) return [];
  const doc = page.doc?.text === page.text ? page.doc : parse(page.text);
  if (optedOut(doc)) return [];
  const pc = new PageContext(page.path, doc, ctx, doc.frontMatter?.data ?? null, page.markerSize);
  const findings = runRules(pc, signal);
  throwIfAborted(signal);
  const regions = findIgnoreRegions(doc);
  const text = page.text;
  // Inside unresolved merge conflicts the Markdown structure is garbage (`=======` reads as a heading underline):
  // only the conflict itself is reported there, no structure findings.
  const conflicts = conflictRegions(text, page.markerSize);
  const inConflict = (f: Finding) => conflicts.some((c) => f.from <= c.to && c.from <= f.to);
  const drafts: Omit<Problem, 'id'>[] = [];
  for (const f of findings) {
    const info = ruleInfo(f.rule);
    const effective = pc.severity(f.rule);
    if (effective === 'off' || covered(regions, f, info.category)) continue;
    if (info.category === 'structure' && conflicts.length > 0 && inConflict(f)) continue;
    let from = Math.max(0, Math.min(f.from, f.to, text.length));
    let to = Math.min(text.length, Math.max(f.from, f.to));
    if (from === to && from !== 0) {
      if (to < text.length) to++;
      else from--;
    }
    const pos = pc.lines.positionAt(from);
    drafts.push({
      rule: f.rule,
      category: info.category,
      severity: f.demote ? demote(effective) : effective,
      page: page.path,
      from,
      to,
      line: pos.line,
      column: pos.column,
      quote: quoteAt(text, from, to),
      message: f.message,
      fixes: f.fixes ?? [],
      actions: f.actions ?? [],
      ...(f.data ? { data: f.data } : {}),
      ...(f.related && f.related.length > 0 ? { related: f.related } : {}),
    });
  }
  drafts.sort(
    (a, b) =>
      a.from - b.from || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0) || a.to - b.to || (a.message < b.message ? -1 : a.message > b.message ? 1 : 0),
  );
  const seen = new Map<string, number>();
  const out: Problem[] = [];
  for (const d of drafts) {
    const key = `${d.rule}\u0000${d.quote.exact}`;
    const n = seen.get(key) ?? 0;
    seen.set(key, n + 1);
    const p: Problem = { id: problemId(d.rule, d.page, d.quote.exact, n), ...d };
    if (!ctx.ignored(p)) out.push(p);
  }
  return out;
}

/**
 * The http(s) URLs of a page that the opt-in external link check should fetch (FR-CHECK-11): inline links and
 * images, HTML `href`/`src`, definitions, autolinks and literal URLs; without fragments, deduplicated, in document
 * order. Ignored domains, ignored pages, `checks: false`, `gitedit-ignore links` regions and turned-off external
 * rules are respected. Results are looked up by exactly these strings (`CheckContext.external`).
 */
export function externalUrlsOf(page: PageInput, config: ChecksConfig): string[] {
  if (isIgnoredPage(config, page.path)) return [];
  const doc = page.doc?.text === page.text ? page.doc : parse(page.text);
  if (optedOut(doc)) return [];
  const fm = doc.frontMatter?.data ?? undefined;
  if (
    effectiveSeverity(config, 'link/external-broken', page.path, fm) === 'off' &&
    effectiveSeverity(config, 'link/external-redirect', page.path, fm) === 'off'
  )
    return [];
  const map = buildSourceMap(doc);
  const regions = findIgnoreRegions(doc);
  const ignored = (at: number) => regions.some((r) => at >= r.range.from && at < r.range.to && regionCovers(r, 'link/external-broken', 'links'));
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (url: string | null, at: number) => {
    if (url === null || seen.has(url) || ignored(at) || domainIgnored(url, config.externalLinks.ignoreDomains)) return;
    seen.add(url);
    out.push(url);
  };
  const items: { at: number; url: string | null }[] = [];
  for (const l of map.links) {
    if (l.kind === 'autolink' || l.kind === 'literal') items.push({ at: l.range.from, url: literalUrl(l) });
    else if (l.dest !== null) {
      const href = hrefOfRaw(l.dest, l.kind === 'html').trim();
      if (isExternalHref(href)) items.push({ at: l.range.from, url: externalKey(href) });
    }
  }
  for (const d of map.definitions) {
    const href = hrefOfRaw(d.dest, false).trim();
    if (isExternalHref(href)) items.push({ at: d.range.from, url: externalKey(href) });
  }
  items.sort((a, b) => a.at - b.at);
  for (const i of items) add(i.url, i.at);
  return out;
}

/**
 * The texts of a page the grammar checker should lint before `checkPage` (FR-CHECK-22): one per prose block, deduplicated,
 * in document order; `[]` when the page is ignored, opts out of checks, has no English language or turns every
 * `grammar/*` rule off. `defaultLanguages` are the user's Settings languages (`GrammarResults.defaultLanguages`).
 */
export function grammarInputsOf(page: PageInput, config: ChecksConfig, defaultLanguages: readonly string[]): GrammarInput[] {
  if (isIgnoredPage(config, page.path)) return [];
  const doc = page.doc?.text === page.text ? page.doc : parse(page.text);
  if (optedOut(doc)) return [];
  const fm = doc.frontMatter?.data ?? null;
  let prose: ReturnType<typeof extractProse> | undefined;
  const g = pageGrammar(
    {
      frontMatter: fm,
      config,
      text: page.text,
      get allProse() {
        prose ??= extractProse(doc, { frontMatterKeys: config.spelling.frontMatterKeys, ignoreRegions: false });
        return prose;
      },
      enabled: (rule) => effectiveSeverity(config, rule, page.path, fm ?? undefined) !== 'off',
    },
    defaultLanguages,
  );
  if (!g) return [];
  const out: GrammarInput[] = [];
  const seen = new Set<string>();
  for (const t of g.texts) {
    if (!t || seen.has(t.text)) continue;
    seen.add(t.text);
    out.push(g.input(t));
  }
  return out;
}
