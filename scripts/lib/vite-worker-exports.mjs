// Vite plugins the desktop renderer (apps/desktop/vite.renderer.config.ts) and the web app (apps/web/vite.config.ts)
// share: their workers must load the DOM-free builds of packages that ship one. Build-time only (Node).

import { readFileSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Worker bundles resolve packages with the `browser` condition like the page, but workers have no `document`:
 * packages that ship a DOM build under `browser` and a DOM-free one under `worker` (micromark's
 * `decode-named-character-reference` uses `document.createElement` in its browser build) must use the `worker`
 * entry. This plugin swaps the resolved file for the package's `worker` export when there is one.
 */
export function workerExportCondition() {
  const cache = new Map();
  const exportsOf = (pkgDir) => {
    if (!cache.has(pkgDir)) {
      try {
        cache.set(pkgDir, JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).exports ?? null);
      } catch {
        cache.set(pkgDir, null);
      }
    }
    return cache.get(pkgDir) ?? null;
  };
  return {
    name: 'gitedit:worker-export-condition',
    enforce: 'pre',
    async resolveId(id, importer, opts) {
      if (!/^(@[\w.-]+\/)?[\w.-]+(\/.*)?$/.test(id) || id.startsWith('@gitedit/')) return null;
      const resolved = await this.resolve(id, importer, { ...opts, skipSelf: true });
      if (!resolved || resolved.external) return resolved;
      const name = id.startsWith('@') ? id.split('/').slice(0, 2).join('/') : id.split('/')[0];
      const file = resolved.id.replace(/\\/g, '/');
      const at = file.lastIndexOf(`/node_modules/${name}/`);
      if (at < 0) return resolved;
      const pkgDir = file.slice(0, at + `/node_modules/${name}`.length);
      const exp = exportsOf(pkgDir);
      if (!exp) return resolved;
      const sub = id.slice(name.length);
      const hasSubpaths = Object.keys(exp).some((k) => k.startsWith('.'));
      const entry = hasSubpaths ? exp[sub ? `.${sub}` : '.'] : sub ? undefined : exp;
      const worker = entry && typeof entry === 'object' ? entry['worker'] : undefined;
      return typeof worker === 'string' ? { ...resolved, id: join(dirname(join(pkgDir, 'package.json')), worker) } : resolved;
    },
  };
}

/**
 * The dev server serves worker modules through the page's pipeline, so `worker.plugins` (build only) does not apply
 * there. Packages whose `browser` build needs `document` are pinned to their DOM-free entry for page and workers
 * alike in dev; the DOM-free build is equivalent, just larger.
 */
const DOM_FREE_IN_DEV = ['decode-named-character-reference'];

/** `resolve.alias` entries for the dev server: {@link DOM_FREE_IN_DEV} pinned to their DOM-free entries. */
export function domFreeAliases() {
  const require = createRequire(import.meta.url);
  // Resolve from micromark as @gitedit/markdown sees it (micromark is the importer of these packages).
  const markdownDir = fileURLToPath(new URL('../../packages/markdown/', import.meta.url));
  const micromark = realpathSync(join(markdownDir, 'node_modules', 'micromark'));
  // Node's resolution uses the `default` condition, i.e. the DOM-free entry (the same file as `worker`).
  return DOM_FREE_IN_DEV.map((name) => ({ find: new RegExp(`^${name}$`), replacement: require.resolve(name, { paths: [micromark] }) }));
}
