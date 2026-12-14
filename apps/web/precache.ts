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
 * its worker), WebAssembly and the other fonts (KaTeX).
 */

/** The part of a Rolldown output chunk this needs. */
export interface ChunkInfo {
  readonly type: 'chunk';
  readonly fileName: string;
  readonly isEntry: boolean;
  readonly isDynamicEntry: boolean;
  readonly facadeModuleId: string | null;
  readonly imports: readonly string[];
}

/** The part of a Rolldown output asset this needs. */
export interface AssetInfo {
  readonly type: 'asset';
  readonly fileName: string;
}

const isOwnModule = (id: string | null): boolean => id !== null && !/[\\/]node_modules[\\/]/.test(id);
const APP_FONT = /^assets\/geist[^/]*\.woff2$/i;
/** Our own module workers (`./repo.worker.ts?worker&url` is emitted as `assets/repo.worker-<hash>.js`). */
const OWN_WORKER = /^assets\/[\w-]+\.worker-[\w-]+\.js$/;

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
    if (!chunk) return;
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
