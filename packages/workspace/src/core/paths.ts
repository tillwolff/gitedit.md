import { extname, type RelPath } from '@gitedit/platform';

/**
 * Path helpers shared by the tree, the loader and the facade.
 */

/** Page files: `.md`, optionally `.markdown`. */
export function isMarkdownPath(p: RelPath): boolean {
  const e = extname(p);
  return e === '.md' || e === '.markdown';
}

const MARKDOWN_EXT = /\.(md|markdown)$/i;

/** A name or path ending in `.md` or `.markdown` (any case); unlike {@link isMarkdownPath} also a bare `.md`. */
export function isMarkdownFile(p: string): boolean {
  return MARKDOWN_EXT.test(p);
}

/**
 * Extensions that count as assets (image, draw.io diagram, PDF, other attachment). Assets
 * appear in the tree (hidden unless "Show assets", FR-TREE-11) even when `include` lists only Markdown and diagrams;
 * other files (source code, configs) never appear.
 */
export const ASSET_EXTENSIONS: ReadonlySet<string> = new Set([
  // images
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.svg',
  '.webp',
  '.avif',
  '.bmp',
  '.ico',
  '.tif',
  '.tiff',
  // diagrams
  '.drawio',
  '.drawio.svg',
  '.drawio.png',
  '.excalidraw',
  '.puml',
  '.mmd',
  // documents and attachments
  '.pdf',
  '.zip',
  '.csv',
  '.tsv',
  '.xlsx',
  '.xls',
  '.docx',
  '.doc',
  '.pptx',
  '.ppt',
  '.odt',
  '.ods',
  '.odp',
  '.txt',
  // media
  '.mp4',
  '.webm',
  '.mov',
  '.mp3',
  '.wav',
  '.ogg',
]);

export function isAssetPath(p: RelPath): boolean {
  return ASSET_EXTENSIONS.has(extname(p));
}

/** `true` if `p` is the folder `folder` itself or inside it (`folder === ''` is the repo root). */
export function isUnder(p: RelPath, folder: RelPath): boolean {
  return folder === '' || p === folder || p.startsWith(`${folder}/`);
}

/** File name without the Markdown extension (`deploy.md` → `deploy`, `notes.markdown` → `notes`). */
export function pageStem(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.markdown')) return name.slice(0, -'.markdown'.length);
  if (lower.endsWith('.md')) return name.slice(0, -'.md'.length);
  return name;
}

export function join(a: RelPath, b: string): RelPath {
  return a === '' ? b : `${a}/${b}`;
}

/** Code-unit comparison (deterministic tie-breaker; `.github` before `apps`). */
export function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
