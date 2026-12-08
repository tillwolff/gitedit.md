import type { Blockquote, Paragraph, Text } from 'mdast';
import type { AlertType, Range } from './types';

/**
 * GitHub alerts (FR-MD-02): `> [!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]`, `[!CAUTION]`.
 *
 * GitHub semantics:
 * - The marker is the whole first line of the blockquote's first paragraph (case-insensitive, trailing spaces
 *   allowed): `> [!NOTE] text` on one line is a plain blockquote.
 * - The marker must be written literally: `> \[!NOTE]` (escaped) or a marker that is a link is not an alert.
 * - An alert needs content after the marker; `> [!NOTE]` alone stays a plain blockquote.
 * - Alerts are not rendered when nested inside other elements (lists, blockquotes): `parse()` only classifies
 *   top-level blockquotes as `alert`; call {@link detectAlert} with `nested: true` to apply that rule elsewhere.
 */
export interface AlertInfo {
  readonly type: AlertType;
  /** Source range of `[!TYPE]` (without trailing spaces). */
  readonly markerRange: Range;
  /** Offset where the alert body starts: the first content after the marker line. */
  readonly bodyFrom: number;
}

const MARKER_RE = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*$/i;

export interface DetectAlertOptions {
  /** The blockquote is nested in another element: GitHub does not render it as an alert. */
  readonly nested?: boolean;
}

/**
 * Alert type and marker of a blockquote, or `null`. With `text` (the parsed source) the marker must also appear
 * literally in the source (rejects `\[!NOTE]`).
 */
export function detectAlert(node: Blockquote, text?: string, options: DetectAlertOptions = {}): AlertInfo | null {
  if (options.nested) return null;
  const first = node.children[0];
  if (!first || first.type !== 'paragraph') return null;
  const head = (first as Paragraph).children[0];
  if (!head || head.type !== 'text') return null;
  const value = (head as Text).value;
  const nl = value.indexOf('\n');
  const firstLine = nl < 0 ? value : value.slice(0, nl);
  const m = MARKER_RE.exec(firstLine);
  if (!m) return null;
  const from = head.position?.start.offset;
  if (text !== undefined && from !== undefined && !text.startsWith('[!', from)) return null;
  // `[!` + type + `]`, without the spaces after it (no trailing-space regex: CodeQL js/polynomial-redos).
  const markerLen = m[1]!.length + 3;
  // The marker must be alone on its line: `> [!NOTE][x](u) text` (a link, emphasis, code... right after the marker)
  // is a plain blockquote on GitHub. Without a newline in the text node, the next inline must be a hard break.
  const nextInline = (first as Paragraph).children[1];
  if (nl < 0 && nextInline && nextInline.type !== 'break') return null;
  if (text !== undefined && from !== undefined) {
    const eol = text.indexOf('\n', from);
    const rest = text.slice(from + markerLen, eol < 0 ? text.length : eol);
    if (!/^[ \t]*\\?$/.test(rest)) return null;
  }
  // Content after the marker line: more text in this paragraph, more inline nodes, or more blocks.
  const restOfText = nl < 0 ? '' : value.slice(nl + 1);
  const hasContent = restOfText.trim() !== '' || (first as Paragraph).children.length > 1 || node.children.length > 1;
  if (!hasContent) return null;
  const markerFrom = from ?? 0;
  let bodyFrom: number;
  if (restOfText.trim() !== '' && text !== undefined && from !== undefined) {
    // First non-space character of the next line inside this text node (after a `> ` prefix in the source).
    const lineEnd = text.indexOf('\n', from);
    let i = lineEnd + 1;
    while (i < text.length && (text[i] === '>' || text[i] === ' ' || text[i] === '\t')) i++;
    bodyFrom = i;
  } else {
    const next = (first as Paragraph).children[1] ?? node.children[1];
    bodyFrom = next?.position?.start.offset ?? markerFrom + markerLen;
  }
  return { type: m[1]!.toUpperCase() as AlertType, markerRange: { from: markerFrom, to: markerFrom + markerLen }, bodyFrom };
}

/** GitHub alert type of a blockquote, or `null` (shorthand for {@link detectAlert}). */
export function alertTypeOf(node: Blockquote, text?: string): AlertType | null {
  return detectAlert(node, text)?.type ?? null;
}
