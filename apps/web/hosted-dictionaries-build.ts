import { createReadStream, existsSync, statSync } from 'node:fs';
import { copyFile, mkdir } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { Plugin } from 'vite';
import { BUNDLED_LANGS, catalogue, dictionaryPaths, ensureDictionaries } from '@gitedit/spell/dictionaries';
import { HOSTED_DICTIONARIES_PREFIX, hostedDictionaryPath } from './src/repo/hosted-dictionaries';

/** Every dictionary the web app serves: the catalogue without the built-in English (US) (`src/repo/hosted-dictionaries.ts`). */
export function hostedDictionaries(): { lang: string; package: string; version: string }[] {
  return catalogue()
    .filter((e) => !e.bundled)
    .map((e) => ({ lang: e.lang, package: e.package, version: e.version }));
}

/** `[URL path, vendored file]` for every file the web app serves (`index.aff`, `index.dic`, `license` per dictionary). */
export function hostedDictionaryFiles(vendored: readonly { lang: string; aff: string; dic: string; license?: string }[]): [string, string][] {
  const byLang = new Map(vendored.map((v) => [v.lang, v]));
  return hostedDictionaries().flatMap((d) => {
    const v = byLang.get(d.lang);
    if (!v?.license) throw new Error(`[web] the ${d.lang} dictionary was not fetched with its licence.`);
    return [
      [hostedDictionaryPath(d.package, d.version, 'aff'), v.aff],
      [hostedDictionaryPath(d.package, d.version, 'dic'), v.dic],
      [hostedDictionaryPath(d.package, d.version, 'license'), v.license],
    ] as [string, string][];
  });
}

/** What the build asks of `ensureDictionaries` (another one in tests). */
export type EnsureDictionaries = typeof ensureDictionaries;

/**
 * The built-in English (US) dictionary is not one of the served ones: Vite bundles `index.aff` and `index.dic` from the
 * same vendor folder (`src/workers/checks.worker.ts`). The build checks these two files against the pinned size and
 * SHA-256 as well (review R3-10), as the desktop build does, and fetches them again when one is missing or is not the
 * pinned file. Without this the web app shipped whatever lay in `packages/spell/vendor/en-US`.
 */
export async function ensureBundledDictionaries(o: Omit<NonNullable<Parameters<EnsureDictionaries>[0]>, 'langs' | 'licenses'> = {}): Promise<void> {
  await ensureDictionaries({ ...o, langs: BUNDLED_LANGS });
}

/**
 * Serves the spelling dictionaries from the app's own origin (D-33, D-60; `src/repo/hosted-dictionaries.ts`): the build
 * fetches every one of the pinned catalogue with its licence text into packages/spell/vendor (verified against the
 * pinned SHA-256; once per machine, about 100 MB) and copies them to `dist/dictionaries/`. They are written after the
 * bundle, so the service worker never precaches them and the first-load budget never counts them: the repo worker
 * downloads one when the user adds the language. The dev server serves them from the vendor folder
 * (`pnpm --filter @gitedit/spell run fetch --all` fetches them). The build also checks the built-in English (US)
 * dictionary, which is bundled ({@link ensureBundledDictionaries}). `o`: other steps in tests.
 */
export function hostedDictionariesPlugin(
  o: { readonly ensureBundled?: typeof ensureBundledDictionaries; readonly ensureHosted?: EnsureDictionaries } = {},
): Plugin {
  const ensureBundled = o.ensureBundled ?? ensureBundledDictionaries;
  const ensureHosted = o.ensureHosted ?? ensureDictionaries;
  let outDir = 'dist';
  let files: [string, string][] = [];
  let root = process.cwd();
  let building = false;
  return {
    name: 'gitedit-webapp-hosted-dictionaries',
    configResolved(config) {
      root = config.root;
      outDir = config.build.outDir;
      building = config.command === 'build';
    },
    async buildStart() {
      if (!building) return;
      // Before any module is loaded, so before Vite reads the bundled files.
      await ensureBundled({ log: (m) => this.info(m) });
      const langs = hostedDictionaries().map((d) => d.lang);
      files = hostedDictionaryFiles(await ensureHosted({ langs, licenses: true, log: (m) => this.info(m) }));
    },
    async writeBundle() {
      if (!building) return;
      for (const [path, source] of files) {
        const target = join(isAbsolute(outDir) ? outDir : join(root, outDir), path);
        await mkdir(join(target, '..'), { recursive: true });
        await copyFile(source, target);
      }
    },
    configureServer(server) {
      // Dev: the vendored files when they are there (`fetch --all`), else a 404 like a missing file in production.
      const known = new Map(
        hostedDictionaries().flatMap((d) =>
          (['aff', 'dic', 'license'] as const).map((kind) => [hostedDictionaryPath(d.package, d.version, kind), { lang: d.lang, kind }] as const),
        ),
      );
      server.middlewares.use((request, response, next) => {
        const path = (request.url ?? '').split('?')[0] ?? '';
        if (!path.startsWith(HOSTED_DICTIONARIES_PREFIX)) return next();
        const file = known.get(path);
        const source = file ? dictionaryPaths(file.lang)[file.kind] : null;
        if (!source || !existsSync(source)) {
          response.statusCode = 404;
          response.end();
          return;
        }
        response.setHeader('Content-Type', file?.kind === 'license' ? 'text/plain; charset=utf-8' : 'application/octet-stream');
        response.setHeader('Content-Length', String(statSync(source).size));
        createReadStream(source)
          .on('error', () => response.destroy())
          .pipe(response);
      });
    },
    configurePreviewServer(server) {
      // `vite preview` (the e2e suite): a missing file is a 404 as in nginx, not the app's index.html in its place.
      server.middlewares.use((request, response, next) => {
        const path = (request.url ?? '').split('?')[0] ?? '';
        if (!path.startsWith(HOSTED_DICTIONARIES_PREFIX)) return next();
        const dist = isAbsolute(outDir) ? outDir : join(root, outDir);
        let file: string;
        try {
          file = join(dist, decodeURIComponent(path));
        } catch {
          file = '';
        }
        if (!file.startsWith(join(dist, HOSTED_DICTIONARIES_PREFIX)) || !existsSync(file) || !statSync(file).isFile()) {
          response.statusCode = 404;
          response.end();
          return;
        }
        next();
      });
    },
  };
}
