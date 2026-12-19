import type { Code, Nodes, Table } from 'mdast';
import { firstYamlError, parseYamlDocuments, slugify, type HeadingRef, type Range } from '@gitedit/markdown';
import type { Fix } from '../types';
import type { Finding, PageContext } from './page';
import { conflictRegions } from './safety';
import { DEFAULT_ACTIONS, rangeSet } from './util';

/**
 * Structure and Markdown hygiene rules (FR-CHECK-16, FR-AI-05): heading levels, H1 count, empty and duplicate
 * headings, table rows, code block languages, JSON/YAML examples, front matter, bare URLs, trailing whitespace
 * and empty pages.
 */

const rangeOf = (n: Nodes): Range | null => {
  const from = n.position?.start.offset;
  const to = n.position?.end.offset;
  return from === undefined || to === undefined ? null : { from, to };
};

function lineEnd(text: string, from: number): number {
  const nl = text.indexOf('\n', from);
  return nl < 0 ? text.length : nl;
}

function headingFindings(pc: PageContext, out: Finding[]): void {
  // Headings made up by unresolved conflict markers (`=======` as a setext underline) do not count.
  const conflicts = conflictRegions(pc.text, pc.markerSize);
  const headings: readonly HeadingRef[] = pc.sourceMap.headings.filter((h) => !conflicts.some((c) => h.range.from <= c.to && c.from <= h.range.to));
  // Only page-level H1s count as the page title; an H1 inside a quote or list item is part of that block.
  const topLevel = new Set<number>();
  for (const n of pc.doc.mdast.children) if (n.type === 'heading' && n.position?.start.offset !== undefined) topLevel.add(n.position.start.offset);
  let prev = 0;
  let firstH1: HeadingRef | null = null;
  // Duplicate anchors among siblings (headings under the same parent heading), like markdownlint MD024
  // `siblings_only`: a changelog repeats "### New" under every version on purpose.
  const slugs = new Map<string, HeadingRef>();
  const parents: { readonly depth: number; readonly index: number }[] = [];
  for (const [index, h] of headings.entries()) {
    while (parents.length > 0 && parents[parents.length - 1]!.depth >= h.depth) parents.pop();
    const parent = parents[parents.length - 1]?.index ?? -1;
    parents.push({ depth: h.depth, index });
    if (prev > 0 && h.depth > prev + 1 && pc.enabled('structure/heading-skip')) {
      out.push({ rule: 'structure/heading-skip', ...h.range, message: `Heading level skipped: H${prev} to H${h.depth}.`, actions: DEFAULT_ACTIONS });
    }
    prev = h.depth;
    if (h.depth === 1 && topLevel.has(h.range.from)) {
      if (firstH1 && pc.enabled('structure/multiple-h1')) {
        out.push({
          rule: 'structure/multiple-h1',
          ...h.range,
          message: 'This page has more than one H1 heading.',
          actions: DEFAULT_ACTIONS,
          related: [{ page: pc.page, ...firstH1.range, message: 'The first H1 heading.' }],
        });
      }
      firstH1 ??= h;
    }
    if (h.text === '' && pc.text.slice(h.contentRange.from, h.contentRange.to).trim() === '') {
      if (pc.enabled('structure/empty-heading'))
        out.push({ rule: 'structure/empty-heading', ...h.range, message: 'This heading is empty.', actions: DEFAULT_ACTIONS });
      continue;
    }
    // Duplicate anchors: GitHub suffixes the second one (`-1`), so links to the plain anchor reach only the first.
    const base = slugify(h.text);
    const key = `${parent}\u0000${base}`;
    const first = slugs.get(key);
    if (first && base !== '' && pc.enabled('structure/duplicate-slug')) {
      out.push({
        rule: 'structure/duplicate-slug',
        ...h.range,
        message: `Another heading on this page has the anchor #${base}, so links to it always go to the first one.`,
        actions: DEFAULT_ACTIONS,
        related: [{ page: pc.page, ...first.range, message: `The first heading with #${base}.` }],
      });
    } else if (!first) slugs.set(key, h);
  }
}

function tableFindings(pc: PageContext, table: Table, out: Finding[]): void {
  const header = table.children[0];
  if (!header) return;
  const expected = header.children.length;
  for (const row of table.children.slice(1)) {
    const r = rangeOf(row);
    if (!r || row.children.length === expected) continue;
    const n = row.children.length;
    out.push({
      rule: 'structure/table-columns',
      ...r,
      message: `This table row has ${n} ${n === 1 ? 'cell' : 'cells'}, but the header has ${expected}.`,
      actions: DEFAULT_ACTIONS,
    });
  }
}

/** Strips `//` and `/* *\/` comments outside JSON strings (examples often annotate JSON). */
function stripJsonComments(s: string): string {
  let out = '';
  let inString = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (inString) {
      out += c;
      if (c === '\\') out += s[++i] ?? '';
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
    } else if (c === '/' && s[i + 1] === '/') {
      while (i < s.length && s[i] !== '\n') {
        out += ' ';
        i++;
      }
      if (i < s.length) out += '\n';
    } else if (c === '/' && s[i + 1] === '*') {
      const end = s.indexOf('*/', i + 2);
      const stop = end < 0 ? s.length : end + 2;
      for (; i < stop; i++) out += s[i] === '\n' ? '\n' : ' ';
      i--;
    } else out += c;
  }
  return out;
}

/** 1-based line of the first JSON syntax error, when the engine says where. */
function jsonErrorLine(value: string, error: unknown): number | null {
  const msg = error instanceof Error ? error.message : '';
  const lc = /line (\d+) column \d+/.exec(msg);
  if (lc) return Number(lc[1]);
  const pos = /position (\d+)/.exec(msg);
  if (pos) return value.slice(0, Number(pos[1])).split('\n').length;
  return null;
}

function dataBlockFindings(pc: PageContext, code: Code, r: Range, out: Finding[]): void {
  const lang = (code.lang ?? '').toLowerCase();
  const isJson = lang === 'json';
  const isYaml = lang === 'yaml' || lang === 'yml';
  if (!isJson && !isYaml) return;
  const value = code.value;
  // Empty, elided (`...`) and templated (`{{ }}`: Helm, Jinja, Liquid) examples are not meant to parse.
  if (value.trim() === '' || value.includes('{{') || value.includes('{%') || (isJson && /\.\.\.|…/.test(value))) return;
  let line: number | null = null;
  let bad = false;
  if (isJson) {
    try {
      JSON.parse(stripJsonComments(value));
    } catch (e) {
      bad = true;
      line = jsonErrorLine(value, e);
    }
  } else {
    try {
      // Never turned into values, so aliases cost nothing here and any number of them is valid YAML.
      for (const doc of parseYamlDocuments(value, { prettyErrors: false }, { maxAliases: Infinity })) {
        const err = firstYamlError(doc);
        if (err) {
          bad = true;
          line = value.slice(0, err.pos[0]).split('\n').length;
          break;
        }
      }
    } catch {
      bad = true;
    }
  }
  if (!bad) return;
  // Point at the offending line inside the block when the block's source lines equal its value.
  const openEnd = lineEnd(pc.text, r.from);
  let target: Range = { from: r.from, to: openEnd };
  const contentFrom = openEnd + 1;
  if (line !== null && pc.text.startsWith(value, contentFrom)) {
    let at = contentFrom;
    for (let i = 1; i < line; i++) at = lineEnd(pc.text, at) + 1;
    const end = lineEnd(pc.text, at);
    if (end > at && at < r.to) target = { from: at, to: Math.min(end, r.to) };
  }
  const kind = isJson ? 'JSON' : 'YAML';
  out.push({
    rule: 'structure/invalid-data-block',
    ...target,
    message: line !== null ? `This ${kind} example is not valid ${kind} (line ${line} of the block).` : `This ${kind} example is not valid ${kind}.`,
    actions: DEFAULT_ACTIONS,
  });
}

function codeFindings(pc: PageContext, out: Finding[]): void {
  const visit = (n: Nodes): void => {
    if (n.type === 'table' && pc.enabled('structure/table-columns')) tableFindings(pc, n, out);
    if (n.type === 'code') {
      const r = rangeOf(n);
      if (!r) return;
      const fenced = /^[ \t]*(?:`{3,}|~{3,})/.test(pc.text.slice(r.from, lineEnd(pc.text, r.from)));
      if (fenced && !n.lang && pc.enabled('structure/code-language')) {
        out.push({
          rule: 'structure/code-language',
          from: r.from,
          to: lineEnd(pc.text, r.from),
          message: 'This code block names no language, so it is shown without highlighting.',
          actions: DEFAULT_ACTIONS,
        });
      }
      if (fenced && pc.enabled('structure/invalid-data-block')) dataBlockFindings(pc, n, r, out);
      return;
    }
    if ('children' in n) for (const c of n.children as Nodes[]) visit(c);
  };
  visit(pc.doc.mdast);
}

function frontMatterFindings(pc: PageContext, out: Finding[]): void {
  if (!pc.enabled('structure/front-matter')) return;
  const fm = pc.doc.frontMatter;
  if (fm?.error) {
    // The error line inside the YAML, as a range in the page.
    let at = fm.valueRange.from;
    for (let i = 1; i < fm.error.line && at < fm.valueRange.to; i++) at = lineEnd(pc.text, at) + 1;
    const end = Math.min(lineEnd(pc.text, at), fm.valueRange.to);
    const range = end > at ? { from: at, to: end } : fm.range;
    // The page line (the opening `---` is line 1), as the Problems row and the Read view's properties name it.
    out.push({
      rule: 'structure/front-matter',
      ...range,
      message: `The front matter is not valid YAML (line ${fm.error.line + 1}).`,
      actions: DEFAULT_ACTIONS,
    });
    return;
  }
  if (fm && fm.data === null && fm.raw.replace(/#.*$/gm, '').trim() !== '') {
    out.push({ rule: 'structure/front-matter', ...fm.range, message: 'The front matter should be a list of “key: value” lines.', actions: DEFAULT_ACTIONS });
    return;
  }
  const required = pc.config.frontMatter.required;
  if (required.length === 0) return;
  const data = fm?.data ?? null;
  const missing = required.filter((k) => {
    const v = data?.[k];
    return v === undefined || v === null || (typeof v === 'string' && v.trim() === '');
  });
  if (missing.length === 0) return;
  const names = missing.map((k) => `“${k}”`).join(', ');
  const range = fm ? { from: fm.range.from, to: lineEnd(pc.text, fm.range.from) } : { from: 0, to: 0 };
  out.push({
    rule: 'structure/front-matter',
    ...range,
    message: fm
      ? `The front matter has no ${names}, which this repository requires.`
      : `This page has no front matter with ${names}, which this repository requires.`,
    actions: DEFAULT_ACTIONS,
    demote: true,
  });
}

/** CommonMark autolinks (spec 6.5): `<scheme:…>` without spaces, controls or angle brackets, and `<email>`. */
const URI_AUTOLINK = /^[A-Za-z][A-Za-z0-9+.-]{1,31}:[^\s<>\p{Cc}]*$/u;
const EMAIL_AUTOLINK = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

function bareUrlFindings(pc: PageContext, out: Finding[]): void {
  if (!pc.enabled('structure/bare-url')) return;
  const raw = pc.doc.raw ?? [];
  for (const l of pc.sourceMap.links) {
    if (l.kind !== 'literal' || l.dest === null) continue;
    // Inside dialect syntax (`{{< figure src="https://…" >}}`) the URL is an argument, not prose.
    if (raw.some((r) => r.range.from < l.range.to && l.range.from < r.range.to)) continue;
    const dest = l.dest;
    const source = pc.text.slice(l.range.from, l.range.to);
    const email = /^[^@\s]+@[^@\s]+$/.test(dest) && !/^[a-z]+:/i.test(dest);
    const fixes: Fix[] = [];
    // `<…>` only where it makes an autolink: GFM finds emails CommonMark does not (`_` in the domain, labels over 63
    // characters), and there the brackets would show as text. Such an email gets a link instead (offered, not applied
    // by Autofix); `www.` addresses have no scheme to add.
    if (!/^www\./i.test(dest) && (URI_AUTOLINK.test(source) || EMAIL_AUTOLINK.test(source))) {
      fixes.push({
        label: `Change to <${dest}>`,
        edits: [
          { from: l.range.from, to: l.range.from, insert: '<' },
          { from: l.range.to, to: l.range.to, insert: '>' },
        ],
        autofix: true,
      });
    } else if (email && source === dest && !/[\\()<>[\]\s]/.test(dest)) {
      const link = `[${dest}](mailto:${dest})`;
      fixes.push({ label: `Change to ${link}`, edits: [{ from: l.range.from, to: l.range.to, insert: link }], autofix: false });
    }
    out.push({
      rule: 'structure/bare-url',
      ...l.range,
      message: email ? 'This email address is written as plain text.' : 'This web address is written as plain text.',
      fixes,
      actions: DEFAULT_ACTIONS,
    });
  }
}

function trailingWhitespaceFindings(pc: PageContext, out: Finding[]): void {
  if (!pc.enabled('structure/trailing-whitespace')) return;
  const text = pc.text;
  if (!/[ \t]\n|[ \t]$/.test(text)) return;
  // Ranges where trailing whitespace is content or meaning: code, math, HTML blocks, front matter, code spans.
  const skip: Range[] = [];
  const breaks: Range[] = [];
  const visit = (n: Nodes): void => {
    const r = rangeOf(n);
    if (!r) return;
    if (n.type === 'code' || n.type === 'math' || n.type === 'html' || n.type === 'yaml' || n.type === 'inlineCode' || n.type === 'inlineMath') {
      skip.push(r);
      return;
    }
    if (n.type === 'break') breaks.push(r);
    if ('children' in n) for (const c of n.children as Nodes[]) visit(c);
  };
  visit(pc.doc.mdast);
  if (pc.doc.frontMatter) skip.push(pc.doc.frontMatter.range);
  for (const r of pc.doc.raw ?? []) skip.push(r.range);
  const inSkip = rangeSet(skip);
  const inBreak = rangeSet(breaks);
  let pos = 0;
  while (pos <= text.length) {
    const end = lineEnd(text, pos);
    let ws = end;
    while (ws > pos && (text[ws - 1] === ' ' || text[ws - 1] === '\t')) ws--;
    if (ws < end && !inSkip(ws, end) && !inBreak(ws, end + 1)) {
      out.push({
        rule: 'structure/trailing-whitespace',
        from: ws,
        to: end,
        message: 'This line ends with spaces or tabs.',
        fixes: [{ label: 'Remove trailing whitespace', edits: [{ from: ws, to: end, insert: '' }], autofix: true }],
        actions: DEFAULT_ACTIONS,
      });
    }
    if (end >= text.length) break;
    pos = end + 1;
  }
}

function emptyPageFindings(pc: PageContext, out: Finding[]): void {
  if (!pc.enabled('structure/empty-page')) return;
  const body = pc.text.slice(pc.doc.frontMatter ? pc.doc.frontMatter.range.to : 0);
  if (body.trim() === '') out.push({ rule: 'structure/empty-page', from: 0, to: 0, message: 'This page has no content yet.', actions: DEFAULT_ACTIONS });
}

export function checkStructure(pc: PageContext): Finding[] {
  const out: Finding[] = [];
  headingFindings(pc, out);
  codeFindings(pc, out);
  frontMatterFindings(pc, out);
  bareUrlFindings(pc, out);
  trailingWhitespaceFindings(pc, out);
  emptyPageFindings(pc, out);
  return out;
}
