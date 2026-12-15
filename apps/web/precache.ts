/**
 * Which built files the service worker caches when it installs (`vite.config.ts` `serviceWorkerPlugin`): the app shell,
 * so the app opens and every screen works offline after one visit, but not the large optional parts a first visit may
 * never use. Those are cached the first time they load (`src/sw-plan.ts`).
 *
 * Precached:
 * - `index.html` and the files in `public/` (icons, manifest);
 * - the entry chunk and everything it imports statically;
 * - every lazily loaded chunk of our own code (a module outside `node_modules`: the screens, dialogs, previews) and
 *   what it imports statically;
 * - every stylesheet, the app's own font (Geist) and our own workers (the repo worker).
 *
 * Left for first use: lazily loaded third-party chunks (Shiki's languages and themes, MathJax and its fonts, pdf.js and
 * its worker), WebAssembly and the other fonts (KaTeX). A chunk that holds a module of {@link FIRST_USE} (Harper,
 * draw.io, MathJax, pdf.js) is never precached, even when one of our own lazily loaded modules is its entry (MathJax's
 * `packages/render/src/mathjax.ts`), and neither is what only it imports (MathJax's fonts). The first-load budget
 * (`first-load.ts`) fails the build when a precached chunk imports one of them statically.
 */

/**
 * The large parts that load only when first used and are cached only then (F58, the web plan's first-load budget):
 * Harper's grammar checker (WebAssembly, about 8 MB), draw.io's editor, MathJax with its fonts and pdf.js. Matched
 * against module ids and, for files the workers bring along, built file names.
 */
export const FIRST_USE: readonly { readonly name: string; readonly module: RegExp; readonly file: RegExp }[] = [
  { name: 'Harper', module: /[\\/]node_modules[\\/]harper\.js[\\/]/, file: /^assets\/harper[\w.-]*$/ },
  { name: 'draw.io', module: /[\\/]packages[\\/]drawio[\\/](vendor|webapp)[\\/]/, file: /^(assets\/)?drawio[\\/]/ },
  { name: 'MathJax', module: /[\\/]node_modules[\\/](@mathjax|mathjax[\w-]*|mhchemparser)[\\/]/, file: /^assets\/mathjax-[\w-]+\.js$/ },
  { name: 'pdf.js', module: /[\\/]node_modules[\\/]pdfjs-dist[\\/]/, file: /^assets\/pdf(\.worker\.min)?-[\w-]+\.m?js$/ },
];

/** The {@link FIRST_USE} part a chunk holds a module of, or `null`. */
export function firstUsePart(chunk: Pick<ChunkInfo, 'moduleIds'>): string | null {
  for (const id of chunk.moduleIds ?? []) for (const part of FIRST_USE) if (part.module.test(id)) return part.name;
  return null;
}

/** The part of a Rolldown output chunk this needs. */
export interface ChunkInfo {
  readonly type: 'chunk';
  readonly fileName: string;
  readonly isEntry: boolean;
  readonly isDynamicEntry: boolean;
  readonly facadeModuleId: string | null;
  readonly imports: readonly string[];
  /** The modules in the chunk (Rolldown's `moduleIds`); absent: none of {@link FIRST_USE}. */
  readonly moduleIds?: readonly string[];
}

/** The part of a Rolldown output asset this needs. */
export interface AssetInfo {
  readonly type: 'asset';
  readonly fileName: string;
}

const isOwnModule = (id: string | null): boolean => id !== null && !/[\\/]node_modules[\\/]/.test(id);
const APP_FONT = /^assets\/geist[^/]*\.woff2$/i;
/** Our own module workers (`./repo.worker.ts?worker&url` is emitted as `assets/repo.worker-<hash>.js`). */
export const OWN_WORKER = /^assets\/[\w-]+\.worker-[\w-]+\.js$/;

/**
 * The URL paths to precache (sorted), from the bundle (`entry` names the HTML entry's chunk) and the files of `public/`
 * (as URL paths). The worker itself (`swFileName`) and source maps are never in it.
 */
export function precacheList(
  bundle: Readonly<Record<string, ChunkInfo | AssetInfo>>,
  entry: string,
  publicFiles: readonly string[],
  swFileName = 'sw.js',
): string[] {
  const chunks = new Map<string, ChunkInfo>();
  for (const item of Object.values(bundle)) if (item.type === 'chunk') chunks.set(item.fileName, item);

  const picked = new Set<string>();
  const visit = (fileName: string) => {
    if (picked.has(fileName)) return;
    const chunk = chunks.get(fileName);
    if (!chunk || firstUsePart(chunk) !== null) return;
    picked.add(fileName);
    for (const dep of chunk.imports) visit(dep);
  };
  const entryChunk = [...chunks.values()].find((c) => c.isEntry && c.fileName === entry);
  if (!entryChunk) throw new Error(`precacheList: the entry chunk ${entry} is not in the bundle.`);
  visit(entryChunk.fileName);
  for (const chunk of chunks.values()) if (chunk.isDynamicEntry && isOwnModule(chunk.facadeModuleId)) visit(chunk.fileName);

  for (const item of Object.values(bundle)) {
    if (item.type !== 'asset') continue;
    if (item.fileName === 'index.html' || item.fileName.endsWith('.css') || APP_FONT.test(item.fileName) || OWN_WORKER.test(item.fileName))
      picked.add(item.fileName);
  }
  picked.delete(swFileName);
  return [...[...picked].filter((f) => !f.endsWith('.map')).map((f) => `/${f}`), ...publicFiles].sort();
}
