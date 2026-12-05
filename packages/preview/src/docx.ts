import { GitEditError } from '@gitedit/platform';
import { GITHUB_SANITIZE_SCHEMA, sanitizeTree } from '@gitedit/render';
import type { Element, Nodes, Root } from 'hast';
import { raw } from 'hast-util-raw';
import type { Schema } from 'hast-util-sanitize';
import { toHtml } from 'hast-util-to-html';
import { checkPackageSize } from './ooxml';

/**
 * Word documents (`.docx`, `.docm`; FR-ASSET-12) through mammoth: headings, paragraphs, lists, tables, links,
 * footnotes, bold, italic, strikethrough and embedded pictures as clean HTML; page layout, fonts and colours are left
 * out (the preview reads like a page of the app). mammoth never reads linked files (`externalFileAccess: false`).
 *
 * The HTML then goes through the GitHub sanitize schema like every rendered page (FR-MD-09), with one addition:
 * pictures are kept only as `data:image/…` URLs (the document's own images), so a preview never makes a request.
 */

/** Title and subtitle styles read as headings; the rest is mammoth's default style map. */
const STYLE_MAP = ["p[style-name='Title'] => h1:fresh", "p[style-name='Subtitle'] => h2:fresh"];

const DOCUMENT_SCHEMA: Schema = {
  ...GITHUB_SANITIZE_SCHEMA,
  protocols: { ...GITHUB_SANITIZE_SCHEMA.protocols, src: ['data'] },
};

const DATA_IMAGE = /^data:image\/(png|jpe?g|gif|webp|bmp|svg\+xml|x-emf|x-wmf|tiff);base64,/i;

interface MammothLike {
  convertToHtml(input: unknown, options?: unknown): Promise<{ value: string }>;
  extractRawText(input: unknown): Promise<{ value: string }>;
}

let mammothModule: Promise<MammothLike> | undefined;
function loadMammoth(): Promise<MammothLike> {
  // Its own chunk in the worker bundle: only loaded when a Word document is previewed.
  return (mammothModule ??= import('mammoth').then((m) => ((m as { default?: MammothLike }).default ?? m) as MammothLike));
}

/** mammoth takes `buffer` in Node and `arrayBuffer` in browsers and workers; both are passed. */
function input(bytes: Uint8Array): unknown {
  const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return { arrayBuffer, buffer: bytes };
}

/** The document as sanitized HTML (the simple view, when the viewer frame cannot show it). */
export async function docxToHtml(bytes: Uint8Array): Promise<string> {
  checkPackageSize(bytes);
  const mammoth = await loadMammoth();
  let html: string;
  try {
    html = (await mammoth.convertToHtml(input(bytes), { styleMap: STYLE_MAP, externalFileAccess: false })).value;
  } catch (err) {
    throw new GitEditError('PARSE_ERROR', 'This file could not be read: it is damaged or not a Word document.', { cause: err });
  }
  return toHtml(sanitizeDocumentTree(html));
}

/** The document's text, one paragraph per line (for the text diff, FR-ASSET-14). */
export async function docxToText(bytes: Uint8Array): Promise<string> {
  checkPackageSize(bytes);
  const mammoth = await loadMammoth();
  let text: string;
  try {
    text = (await mammoth.extractRawText(input(bytes))).value;
  } catch (err) {
    throw new GitEditError('PARSE_ERROR', 'This file could not be read: it is damaged or not a Word document.', { cause: err });
  }
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== '')
    .join('\n');
}

/** HTML from a converter through the GitHub schema; pictures only as `data:image/…`, everything else dropped. */
export function sanitizeDocumentHtml(html: string): string {
  return toHtml(sanitizeDocumentTree(html));
}

function sanitizeDocumentTree(html: string): Root {
  const tree = raw({ type: 'root', children: [{ type: 'raw', value: html }] } as unknown as Root) as Root;
  const clean = sanitizeTree(tree, DOCUMENT_SCHEMA);
  const walk = (node: Nodes): void => {
    if (!('children' in node)) return;
    node.children = node.children.filter(
      (c) => !(c.type === 'element' && c.tagName === 'img' && !DATA_IMAGE.test(String((c as Element).properties['src'] ?? ''))),
    );
    for (const c of node.children) walk(c as Nodes);
  };
  walk(clean);
  return clean;
}
