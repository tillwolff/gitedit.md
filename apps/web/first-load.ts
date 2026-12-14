/**
 * The web app's first-load budget (F58, the web plan's phase 5): what a first visit downloads, checked on every build
 * (`vite.config.ts` `serviceWorkerPlugin`), so the app stays quick to open and the large optional parts stay optional.
 *
 * - **Start page**: what the browser downloads for the start page (`/`): `index.html`, the entry chunk and everything it
 *   imports statically (the `modulepreload` links), their stylesheets, the app font (Geist's Latin files) and the repo
 *   worker, which the real services start at once (the workspace, markdown and checks workers start when a repository
 *   opens, `src/lazy-workers.ts`; the demo starts none). KaTeX's JavaScript ({@link NOT_ON_START_PAGE}) may not be on it.
 * - **Precache**: everything the service worker downloads in the background at install so the app works offline
 *   (`precache.ts`), the start page included.
 * - **First use only**: Harper, draw.io, MathJax and pdf.js ({@link FIRST_USE}) are never in either. A precached chunk
 *   that imports one of their chunks statically would load it on the first visit (and break offline, as the chunk it
 *   needs is not cached), so the build fails on that too, and so does a precached worker that imports a file which is
 *   not precached (worker bundles are assets, so their imports are read from their code).
 *
 * Sizes are gzip at level 6, what nginx.conf sends (`gzip_comp_level 6`). The budgets are the sizes of December 2026 with
 * about 10% to grow; raise them in a pull request that says why, rather than letting them drift.
 */

import { gzipSync } from 'node:zlib';
import { FIRST_USE, firstUsePart, OWN_WORKER, type AssetInfo, type ChunkInfo } from './precache';

/**
 * The budgets in bytes (gzip level 6). Measured on 2026-12-14: start page 977 KB (839 KB of the page itself, 138 KB of
 * the repo worker; 2,130 KB before KaTeX and the demo's mock services left it and the other workers started with the
 * first repository), precache 2,769 KB.
 */
export const FIRST_LOAD_BUDGET = { startPage: 1_100 * 1024, precache: 3_000 * 1024 } as const;

/** A built file that is not a chunk, with its content when the budget needs to read it (our workers' bundles). */
export interface BudgetAsset extends AssetInfo {
  readonly source?: string | Uint8Array;
}

/** A chunk as the budget needs it: {@link ChunkInfo} with its stylesheets (Vite's `viteMetadata.importedCss`). */
export interface BudgetChunk extends ChunkInfo {
  readonly viteMetadata?: { readonly importedCss?: ReadonlySet<string> };
}

export interface FirstLoadReport {
  readonly startPage: { readonly files: readonly string[]; readonly gzipBytes: number };
  readonly precache: { readonly files: number; readonly gzipBytes: number };
  /** Why the build fails; empty when it is within budget. */
  readonly problems: readonly string[];
}

/** The gzip size (level 6, as nginx.conf) of some bytes. */
export function gzipSize(bytes: string | Uint8Array): number {
  return gzipSync(typeof bytes === 'string' ? Buffer.from(bytes) : bytes, { level: 6 }).length;
}

/**
 * Parts the start page must not load although they are precached (they are needed offline): KaTeX's JavaScript, which
 * only pages with math use (the page editor and the markdown worker load it). Its stylesheet stays in the app's CSS.
 */
export const NOT_ON_START_PAGE: readonly { readonly name: string; readonly module: RegExp }[] = [{ name: 'KaTeX', module: /[\\/]node_modules[\\/]katex[\\/]/ }];
/** The one worker the start page runs: the repo worker. The others start when a repository opens (`src/lazy-workers.ts`). */
const START_WORKER = /^assets\/repo\.worker-[\w-]+\.js$/;
/** The Geist files a Latin page loads (the other subsets load only for text that needs them; all are precached). */
const START_FONT = /^assets\/geist(-mono)?-latin-wght-normal-[\w-]+\.woff2$/i;
/** A static import in a built worker (`import{a}from"./x.js"`, `import"./x.js"`); `import(` is a dynamic one. */
const STATIC_IMPORT = /(?:\bfrom|\bimport)\s*["']\.\/([\w.-]+\.m?js)["']/g;
const kb = (bytes: number) => `${Math.round(bytes / 1024).toLocaleString('en-US')} KB`;

/**
 * Measures a build against {@link FIRST_LOAD_BUDGET}. `bundle` is the build's output (file name to chunk or asset),
 * `entry` the HTML entry's chunk, `precache` the precached URL paths (`precacheList()`), `sizeOf` the gzip size of a
 * file by its name in the bundle or URL path in `public/`.
 */
export function firstLoadReport(
  bundle: Readonly<Record<string, BudgetChunk | BudgetAsset>>,
  entry: string,
  precache: readonly string[],
  sizeOf: (fileName: string) => number,
  budget: { readonly startPage: number; readonly precache: number } = FIRST_LOAD_BUDGET,
): FirstLoadReport {
  const problems: string[] = [];
  const chunks = new Map<string, BudgetChunk>();
  for (const item of Object.values(bundle)) if (item.type === 'chunk') chunks.set(item.fileName, item);

  // The start page: the entry and its static imports, their stylesheets, the app font and index.html.
  const startPage = new Set<string>(['index.html']);
  const visit = (fileName: string, from: string | null) => {
    const chunk = chunks.get(fileName);
    if (!chunk || startPage.has(fileName)) return;
    const part = firstUsePart(chunk);
    if (part) problems.push(`${part} is on the start page: ${from ?? 'the entry'} imports ${fileName} statically. Load it with import() where it is used.`);
    for (const never of NOT_ON_START_PAGE)
      if (chunk.moduleIds?.some((id) => never.module.test(id)))
        problems.push(`${never.name} is on the start page: ${from ?? 'the entry'} imports ${fileName} statically. Load it with import() where it is used.`);
    startPage.add(fileName);
    for (const css of chunk.viteMetadata?.importedCss ?? []) startPage.add(css);
    for (const dep of chunk.imports) visit(dep, fileName);
  };
  visit(entry, null);
  for (const name of Object.keys(bundle)) if (START_FONT.test(name) || START_WORKER.test(name)) startPage.add(name);

  // The precache: never a first-use part, and never a chunk that needs one offline.
  const precached = new Set(precache.map((p) => p.replace(/^\//, '')));
  for (const fileName of precached) {
    for (const part of FIRST_USE) if (part.file.test(fileName)) problems.push(`${part.name} is precached (${fileName}); it must load on first use only.`);
    const item = bundle[fileName];
    if (item?.type === 'asset' && OWN_WORKER.test(fileName) && item.source !== undefined) {
      const code = typeof item.source === 'string' ? item.source : new TextDecoder().decode(item.source);
      for (const [, dep] of code.matchAll(STATIC_IMPORT)) {
        const target = `assets/${dep}`;
        if (!precached.has(target)) problems.push(`${fileName} imports ${target} statically, which is not precached, so the worker would not start offline.`);
      }
    }
    const chunk = chunks.get(fileName);
    if (!chunk) continue;
    for (const dep of chunk.imports) {
      const depChunk = chunks.get(dep);
      const part = depChunk ? firstUsePart(depChunk) : null;
      if (part && !startPage.has(fileName))
        problems.push(`${fileName} imports ${part} (${dep}) statically, so it would not open offline. Load ${part} with import() where it is used.`);
    }
  }

  const startBytes = [...startPage].reduce((sum, f) => sum + sizeOf(f), 0);
  const precacheBytes = [...precached].reduce((sum, f) => sum + sizeOf(f), 0);
  if (startBytes > budget.startPage)
    problems.push(
      `The start page needs ${kb(startBytes)} (gzip), over its budget of ${kb(budget.startPage)}. Load what it does not need at once with import(), or raise FIRST_LOAD_BUDGET in apps/web/first-load.ts and say why.`,
    );
  if (precacheBytes > budget.precache)
    problems.push(
      `The service worker precaches ${kb(precacheBytes)} (gzip), over its budget of ${kb(budget.precache)}. Leave large optional parts to first use (precache.ts), or raise FIRST_LOAD_BUDGET in apps/web/first-load.ts and say why.`,
    );
  return {
    startPage: { files: [...startPage].sort(), gzipBytes: startBytes },
    precache: { files: precached.size, gzipBytes: precacheBytes },
    problems,
  };
}

/** The line the build prints. */
export function formatFirstLoad(report: FirstLoadReport, budget: { readonly startPage: number; readonly precache: number } = FIRST_LOAD_BUDGET): string {
  return `first load (gzip): start page ${kb(report.startPage.gzipBytes)} of ${kb(budget.startPage)}, precache ${kb(report.precache.gzipBytes)} of ${kb(budget.precache)} (${report.precache.files} files)`;
}
