/**
 * Small text helpers for app context and tool results (FR-AI-15, FR-AI-21): positions as lines, the block around a
 * position, the section heading, remote image addresses (FR-AI-13) and unified diffs. Offsets are UTF-16 offsets into
 * canonical text (LF only).
 */

/** 1-based line and column of `offset`. */
export function lineColumn(text: string, offset: number): { readonly line: number; readonly column: number } {
  const at = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let start = 0;
  for (let i = text.indexOf('\n'); i >= 0 && i < at; i = text.indexOf('\n', i + 1)) {
    line++;
    start = i + 1;
  }
  return { line, column: at - start + 1 };
}

/**
 * The block around `from..to`: from the blank line (or start) before it to the blank line (or end) after it, the way
 * Markdown separates paragraphs, list items and fences loosely. Cut to `max` characters around the range.
 */
export function blockAround(text: string, from: number, to = from, max = 2000): { readonly text: string; readonly from: number; readonly to: number } {
  const a = Math.max(0, Math.min(from, text.length));
  const b = Math.max(a, Math.min(to, text.length));
  let start = text.lastIndexOf('\n\n', a > 0 ? a - 1 : 0);
  start = start < 0 ? 0 : start + 2;
  if (start > a) start = a;
  let end = text.indexOf('\n\n', b);
  end = end < 0 ? text.length : end;
  if (end - start > max) {
    const half = Math.floor((max - (b - a)) / 2);
    start = Math.max(start, a - Math.max(0, half));
    end = Math.min(end, b + Math.max(0, half));
  }
  return { text: text.slice(start, end), from: start, to: end };
}

/** The text of the ATX heading (`## Deploy steps`) above `offset`, `null` when there is none. Fences are skipped. */
export function headingBefore(text: string, offset: number): string | null {
  const lines = text.slice(0, Math.max(0, Math.min(offset, text.length))).split('\n');
  let heading: string | null = null;
  let fence: string | null = null;
  for (const l of lines) {
    const f = /^\s{0,3}(`{3,}|~{3,})/.exec(l);
    if (f) {
      if (fence === null) fence = f[1]![0]!;
      else if (f[1]![0] === fence) fence = null;
      continue;
    }
    if (fence !== null) continue;
    const h = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/.exec(l);
    if (h && h[1]) heading = h[1];
  }
  return heading;
}

/**
 * `http(s)` addresses of images in Markdown or HTML (`![alt](https://…)`, `![alt][ref]` with `[ref]: https://…`,
 * `<img src>`, `srcset`): what an AI edit may not make load by itself (FR-AI-13).
 */
export function remoteImageUrls(markdown: string): string[] {
  const out = new Set<string>();
  const add = (u: string | undefined) => {
    if (!u) return;
    const v = u.trim().replace(/^<|>$/g, '');
    if (!/^https?:\/\//i.test(v) && !v.startsWith('//')) return;
    try {
      out.add(new URL(v, 'https://invalid.invalid/').href);
    } catch {
      // not a URL
    }
  };
  for (const m of markdown.matchAll(/!\[[^\]]*\]\(\s*(<[^>]*>|[^\s)]+)/g)) add(m[1]);
  const refs = new Map<string, string>();
  for (const m of markdown.matchAll(/^\s{0,3}\[([^\]]+)\]:\s*(<[^>]*>|\S+)/gm)) refs.set(m[1]!.toLowerCase(), m[2]!);
  for (const m of markdown.matchAll(/!\[([^\]]*)\](?:\[([^\]]*)\])?(?!\()/g)) add(refs.get((m[2] || m[1] || '').toLowerCase()));
  for (const m of markdown.matchAll(/<(?:img|source)\b[^>]*>/gi)) {
    const tag = m[0];
    add(/\bsrc\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1]);
    const set = /\bsrcset\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
    if (set) for (const part of set.split(',')) add(part.trim().split(/\s+/)[0]);
  }
  return [...out];
}

/**
 * A unified diff of two texts (3 lines of context), for the `diff` tool and commit message suggestions. Lines are
 * compared exactly; long common starts and ends are skipped first, so large files with small changes stay cheap.
 */
export function unifiedDiff(oldText: string, newText: string, o: { readonly path?: string; readonly context?: number } = {}): string {
  if (oldText === newText) return '';
  const a = oldText.split('\n');
  const b = newText.split('\n');
  const ctx = o.context ?? 3;
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++;
  let suf = 0;
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++;
  const am = a.slice(pre, a.length - suf);
  const bm = b.slice(pre, b.length - suf);
  const ops = lineOps(am, bm);
  // Rows: ' ' context, '-' removed, '+' added, with 0-based old/new line numbers.
  type Row = { readonly t: ' ' | '-' | '+'; readonly line: string; readonly ai: number; readonly bi: number };
  const rows: Row[] = [];
  for (let i = 0; i < pre; i++) rows.push({ t: ' ', line: a[i]!, ai: i, bi: i });
  let ai = pre;
  let bi = pre;
  for (const op of ops) {
    if (op === '=') rows.push({ t: ' ', line: a[ai]!, ai: ai++, bi: bi++ });
    else if (op === '-') rows.push({ t: '-', line: a[ai]!, ai: ai++, bi });
    else rows.push({ t: '+', line: b[bi]!, ai, bi: bi++ });
  }
  for (let i = 0; i < suf; i++) rows.push({ t: ' ', line: a[ai]!, ai: ai++, bi: bi++ });
  const out: string[] = [];
  if (o.path) out.push(`--- a/${o.path}`, `+++ b/${o.path}`);
  let i = 0;
  while (i < rows.length) {
    if (rows[i]!.t === ' ') {
      i++;
      continue;
    }
    let start = Math.max(0, i - ctx);
    let end = i;
    // Extend the hunk while changes are within 2*ctx lines of each other.
    for (;;) {
      while (end < rows.length && rows[end]!.t !== ' ') end++;
      let next = end;
      while (next < rows.length && rows[next]!.t === ' ' && next - end < 2 * ctx) next++;
      if (next < rows.length && rows[next]!.t !== ' ') end = next;
      else break;
    }
    const stop = Math.min(rows.length, end + ctx);
    const hunk = rows.slice(start, stop);
    const oldStart = hunk.find((r) => r.t !== '+')?.ai ?? hunk[0]!.ai;
    const newStart = hunk.find((r) => r.t !== '-')?.bi ?? hunk[0]!.bi;
    const oldCount = hunk.filter((r) => r.t !== '+').length;
    const newCount = hunk.filter((r) => r.t !== '-').length;
    out.push(`@@ -${oldStart + 1},${oldCount} +${newStart + 1},${newCount} @@`);
    for (const r of hunk) out.push(`${r.t}${r.line}`);
    i = stop;
    start = stop;
  }
  return out.join('\n');
}

/** Line operations turning `a` into `b` (LCS; cheap for the middle part left after skipping common ends). */
function lineOps(a: readonly string[], b: readonly string[]): ('=' | '-' | '+')[] {
  const n = a.length;
  const m = b.length;
  if (n === 0) return Array<'+'>(m).fill('+');
  if (m === 0) return Array<'-'>(n).fill('-');
  if (n * m > 4_000_000) return [...Array<'-'>(n).fill('-'), ...Array<'+'>(m).fill('+')];
  const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
  const ops: ('=' | '-' | '+')[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push('=');
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
      ops.push('-');
      i++;
    } else {
      ops.push('+');
      j++;
    }
  }
  while (i++ < n) ops.push('-');
  while (j++ < m) ops.push('+');
  return ops;
}

/** Added and removed line counts of a unified diff. */
export function diffStat(diff: string): { readonly added: number; readonly removed: number } {
  let added = 0;
  let removed = 0;
  for (const l of diff.split('\n')) {
    if (l.startsWith('+++') || l.startsWith('---')) continue;
    if (l.startsWith('+')) added++;
    else if (l.startsWith('-')) removed++;
  }
  return { added, removed };
}

/** The markers that set repository content and app-added context apart from the user's words (FR-AI-12, FR-AI-44). */
const MARKERS = /<(\/?)(repository-content|app-context|added-context)(?=[\s>/]|$)/gi;

/**
 * Untrusted text that goes between the app's markers (FR-AI-12): a marker inside it is written with `&lt;`, so text
 * from a page can not end its `<repository-content>` and pose as the user's words or as the app's context.
 */
export function neutralizeMarkers(body: string): string {
  return body.replace(MARKERS, '&lt;$1$2');
}
