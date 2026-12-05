import type { ReactNode } from 'react';

/**
 * A small Markdown look for the Merge panes and result (Merge.md §2.2: StepLine, InlineCode, bold, word marks).
 * Conflict regions are a few lines of Markdown, and the panes need word-level highlights at exact source offsets
 * (`mineHighlights` / `theirsHighlights` are ranges into the region text), so this renders the common block and
 * inline syntax directly instead of going through the page renderer: headings, list items (number kept as written),
 * paragraphs, quotes, fenced code, tables (as mono rows), rules; `**strong**`, `*em*`, `` `code` ``, links (text
 * only). Anything else shows as written. Nothing here produces HTML strings (Trusted Types).
 */

export interface Span {
  readonly from: number;
  readonly to: number;
}

export type LiteBlock =
  | { readonly kind: 'heading'; readonly level: number; readonly spans: readonly Span[] }
  | { readonly kind: 'item'; readonly marker: string; readonly spans: readonly Span[] }
  | { readonly kind: 'para'; readonly spans: readonly Span[] }
  | { readonly kind: 'quote'; readonly spans: readonly Span[]; readonly alert?: string }
  | { readonly kind: 'code'; readonly text: string }
  | { readonly kind: 'table'; readonly rows: readonly Span[] }
  | { readonly kind: 'rule' };

const FENCE = /^\s*(`{3,}|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})(?:\s+|$)/;
const ORDERED = /^\s*(\d{1,9}[.)])\s+/;
const BULLET = /^\s*[-*+]\s+/;
const QUOTE = /^ {0,3}>\s?/;
const TABLE = /^\s*\|/;
const ALERT = /^\[!(note|tip|important|warning|caution)\]\s*$/i;
const ALERT_LABEL: Record<string, string> = { NOTE: 'Note', TIP: 'Tip', IMPORTANT: 'Important', WARNING: 'Warning', CAUTION: 'Caution' };
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;

/** Splits Markdown into blocks; spans are content ranges into `text` (one per source line). */
export function parseLite(text: string): LiteBlock[] {
  const blocks: LiteBlock[] = [];
  type Open =
    | { kind: 'item'; marker: string; spans: Span[] }
    | { kind: 'para'; spans: Span[] }
    | { kind: 'quote'; spans: Span[]; alert?: string }
    | { kind: 'table'; rows: Span[] };
  let open: Open | null = null;
  let fence: string | null = null;
  let code: string[] = [];
  const flush = () => {
    if (open) blocks.push(open);
    open = null;
  };
  let start = 0;
  for (const line of text.split('\n')) {
    const s = start;
    start += line.length + 1;
    if (fence !== null) {
      const f = FENCE.exec(line);
      if (f && f[1]![0] === fence[0] && f[1]!.length >= fence.length && line.trim() === f[1]) {
        blocks.push({ kind: 'code', text: code.join('\n') });
        fence = null;
        code = [];
      } else code.push(line.replace(/^ {0,3}/, ''));
      continue;
    }
    const f = FENCE.exec(line);
    if (f) {
      flush();
      fence = f[1]!;
      continue;
    }
    if (line.trim() === '') {
      flush();
      continue;
    }
    const lead = line.length - line.trimStart().length;
    const h = HEADING.exec(line);
    if (h) {
      flush();
      const end = line.replace(/\s+#+\s*$/, '').length;
      blocks.push({ kind: 'heading', level: h[1]!.length, spans: [{ from: s + h[0].length, to: s + Math.max(h[0].length, end) }] });
      continue;
    }
    if (RULE.test(line)) {
      flush();
      blocks.push({ kind: 'rule' });
      continue;
    }
    const o = ORDERED.exec(line);
    const b = o ? null : BULLET.exec(line);
    if (o || b) {
      flush();
      const m = (o ?? b)!;
      open = { kind: 'item', marker: o ? o[1]! : '•', spans: [{ from: s + m[0].length, to: s + line.length }] };
      continue;
    }
    const q = QUOTE.exec(line);
    if (q) {
      if (open?.kind !== 'quote') {
        flush();
        // A GitHub alert (`> [!WARNING]` alone on the first line) shows its label instead of the marker.
        const a = ALERT.exec(line.slice(q[0].length));
        open = { kind: 'quote', spans: [], ...(a ? { alert: ALERT_LABEL[a[1]!.toUpperCase()]! } : {}) };
        if (a) continue;
      }
      open.spans.push({ from: s + q[0].length, to: s + line.length });
      continue;
    }
    if (TABLE.test(line)) {
      if (open?.kind !== 'table') {
        flush();
        open = { kind: 'table', rows: [] };
      }
      if (!/^\s*\|?\s*:?-{2,}/.test(line)) open.rows.push({ from: s + lead, to: s + line.length });
      continue;
    }
    if (open && open.kind !== 'table') {
      open.spans.push({ from: s + lead, to: s + line.length });
      continue;
    }
    flush();
    open = { kind: 'para', spans: [{ from: s + lead, to: s + line.length }] };
  }
  if (fence !== null) blocks.push({ kind: 'code', text: code.join('\n') });
  flush();
  return blocks;
}

export interface InlineToken {
  readonly from: number;
  readonly to: number;
  readonly strong?: boolean;
  readonly em?: boolean;
  readonly code?: boolean;
  readonly link?: boolean;
  readonly mark?: boolean;
}

type Style = Omit<InlineToken, 'from' | 'to'>;

const PUNCT = /[!-/:-@[-`{-~]/;
const WORD = /[\p{L}\p{N}]/u;

function scan(text: string, from: number, to: number, style: Style, out: InlineToken[]): void {
  let i = from;
  let plain = from;
  const flush = (end: number) => {
    if (end > plain) out.push({ from: plain, to: end, ...style });
  };
  while (i < to) {
    const c = text[i]!;
    if (c === '\\' && i + 1 < to && PUNCT.test(text[i + 1]!)) {
      flush(i);
      plain = i + 1;
      i += 2;
      continue;
    }
    if (c === '`') {
      let n = 1;
      while (text[i + n] === '`') n++;
      const ticks = '`'.repeat(n);
      const close = text.indexOf(ticks, i + n);
      if (close !== -1 && close + n <= to) {
        flush(i);
        const pad = close - (i + n) >= 2 && text[i + n] === ' ' && text[close - 1] === ' ' ? 1 : 0;
        out.push({ from: i + n + pad, to: close - pad, ...style, code: true });
        i = close + n;
        plain = i;
        continue;
      }
      i += n;
      continue;
    }
    if (c === '*' || c === '_') {
      const double = text[i + 1] === c;
      const mark = double ? c + c : c;
      const intraword = c === '_' && i > from && WORD.test(text[i - 1]!);
      let close = text.indexOf(mark, i + mark.length + 1);
      // A single `*` does not close on a `**`.
      if (!double) while (close !== -1 && text[close + 1] === c) close = text.indexOf(mark, close + 2);
      if (!intraword && close !== -1 && close + mark.length <= to && text[i + mark.length] !== ' ') {
        flush(i);
        scan(text, i + mark.length, close, { ...style, [double ? 'strong' : 'em']: true }, out);
        i = close + mark.length;
        plain = i;
        continue;
      }
      i += mark.length;
      continue;
    }
    if (c === '[' || (c === '!' && text[i + 1] === '[')) {
      const open = c === '!' ? i + 1 : i;
      const close = text.indexOf(']', open + 1);
      if (close !== -1 && close < to && text[close + 1] === '(') {
        const paren = text.indexOf(')', close + 2);
        if (paren !== -1 && paren < to) {
          flush(i);
          scan(text, open + 1, close, { ...style, link: true }, out);
          i = paren + 1;
          plain = i;
          continue;
        }
      }
    }
    i++;
  }
  flush(to);
}

/** Inline tokens of `text[from, to)` (markup characters dropped), split at highlight boundaries. */
export function inlineTokens(text: string, span: Span, highlights: readonly Span[] = []): InlineToken[] {
  const raw: InlineToken[] = [];
  scan(text, span.from, span.to, {}, raw);
  if (highlights.length === 0) return raw;
  const cuts = [...new Set(highlights.flatMap((h) => [h.from, h.to]))].sort((a, b) => a - b);
  const out: InlineToken[] = [];
  for (const t of raw) {
    let a = t.from;
    for (const c of cuts) {
      if (c <= a || c >= t.to) continue;
      out.push({ ...t, from: a, to: c });
      a = c;
    }
    out.push({ ...t, from: a, to: t.to });
  }
  return out.map((t) => (highlights.some((h) => h.from < t.to && h.to > t.from) ? { ...t, mark: true } : t));
}

export function Inline({
  text,
  spans,
  highlights,
  tone,
}: {
  readonly text: string;
  readonly spans: readonly Span[];
  readonly highlights?: readonly Span[];
  readonly tone?: 'mine' | 'theirs';
}) {
  const nodes: ReactNode[] = [];
  spans.forEach((span, si) => {
    if (si > 0) nodes.push(' ');
    inlineTokens(text, span, highlights).forEach((t, ti) => {
      let node: ReactNode = text.slice(t.from, t.to);
      if (t.code) node = <code className="ge-mg-code">{node}</code>;
      if (t.em) node = <em>{node}</em>;
      if (t.strong) node = <strong className="ge-mg-strong">{node}</strong>;
      if (t.link) node = <span className="ge-mg-link">{node}</span>;
      if (t.mark) node = <mark className={`ge-mg-mark ge-mg-mark--${tone ?? 'mine'}`}>{node}</mark>;
      nodes.push(<span key={`${si}-${ti}`}>{node}</span>);
    });
  });
  return <>{nodes}</>;
}

/**
 * Renders blocks. `line` is the class for list items and paragraphs (StepLine / ResultLine); headings use
 * `ge-mg-h`.
 */
export function LiteBlocks({
  text,
  blocks = parseLite(text),
  highlights,
  tone,
  lineClass = 'ge-mg-step',
}: {
  readonly text: string;
  readonly blocks?: readonly LiteBlock[];
  readonly highlights?: readonly Span[];
  readonly tone?: 'mine' | 'theirs';
  readonly lineClass?: string;
}) {
  return (
    <>
      {blocks.map((b, i) => {
        switch (b.kind) {
          case 'heading':
            return (
              <h3 key={i} className={`ge-mg-h ge-mg-h--${Math.min(b.level, 4)}`}>
                <Inline text={text} spans={b.spans} {...(highlights ? { highlights } : {})} {...(tone ? { tone } : {})} />
              </h3>
            );
          case 'item':
            return (
              <p key={i} className={lineClass}>
                <span className="ge-mg-step__no">{b.marker}</span>
                <span className="ge-mg-step__text">
                  <Inline text={text} spans={b.spans} {...(highlights ? { highlights } : {})} {...(tone ? { tone } : {})} />
                </span>
              </p>
            );
          case 'para':
            return (
              <p key={i} className={`${lineClass} is-para`}>
                <span className="ge-mg-step__text">
                  <Inline text={text} spans={b.spans} {...(highlights ? { highlights } : {})} {...(tone ? { tone } : {})} />
                </span>
              </p>
            );
          case 'quote':
            return (
              <p key={i} className={`${lineClass} is-quote`}>
                <span className="ge-mg-step__text">
                  {b.alert ? <strong className="ge-mg-quote-alert">{b.alert}</strong> : null}
                  <Inline text={text} spans={b.spans} {...(highlights ? { highlights } : {})} {...(tone ? { tone } : {})} />
                </span>
              </p>
            );
          case 'code':
            return (
              <pre key={i} className="ge-mg-pre">
                {b.text}
              </pre>
            );
          case 'table':
            return (
              <pre key={i} className="ge-mg-pre">
                {b.rows.map((r) => text.slice(r.from, r.to)).join('\n')}
              </pre>
            );
          case 'rule':
            return <hr key={i} className="ge-mg-rule" />;
        }
      })}
    </>
  );
}
