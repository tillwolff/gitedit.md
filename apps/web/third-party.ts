import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { mitNotice, thirdPartyNotices } from '../../scripts/lib/third-party.mjs';

/** Where the web app serves its licence texts (F58): `/licenses/THIRD-PARTY-NOTICES.txt`, `/licenses/LICENSE.txt`… */
export const LICENSES_DIR = 'licenses';
export const NOTICES_PATH = `/${LICENSES_DIR}/THIRD-PARTY-NOTICES.txt`;

const here = (path: string) => fileURLToPath(new URL(path, import.meta.url));
const requireFrom = (packageJson: string) => createRequire(here(packageJson));
const packageDir = (name: string, from = './package.json') => dirname(requireFrom(from).resolve(`${name}/package.json`));

/** The modules of every chunk the worker builds made, which the page's bundle does not list (filled by {@link workerModulesPlugin}). */
const workerModules = new Set<string>();

/** For `worker.plugins`: notes the modules of every worker bundle, for {@link thirdPartyNoticesPlugin}. */
export function workerModulesPlugin(): Plugin {
  return {
    name: 'gitedit-webapp-worker-modules',
    apply: 'build',
    generateBundle(_options, bundle) {
      for (const item of Object.values(bundle)) if (item.type === 'chunk') for (const id of item.moduleIds) workerModules.add(id);
    },
  };
}

/**
 * Writes the licence texts the web app serves (F58), as the desktop app ships them in `resources/licenses`:
 * `THIRD-PARTY-NOTICES.txt` (every third-party package of the page's and the workers' bundles with its licence files,
 * from `scripts/lib/third-party.mjs`, then the Rust crates and the Rust standard library inside the TLS client's WebAssembly), GitEdit.md's own
 * `LICENSE.txt` (AGPL-3.0-only), `ATTRIBUTION.txt` (icons copied from other projects) and `dictionary-en.txt` (the
 * built-in spelling dictionary's terms). The build fails on a package
 * with no licence text, so a new dependency cannot ship without its notice. Not precached: About links them, and they
 * are read online (offline, the service worker leaves them to the browser, which says it is offline).
 */
export function thirdPartyNoticesPlugin(): Plugin {
  return {
    name: 'gitedit-webapp-third-party-notices',
    apply: 'build',
    // The workers are built during this build (when the page's modules load), after this: a second build in the same
    // process starts from nothing.
    buildStart() {
      workerModules.clear();
    },
    async generateBundle(_options, bundle) {
      const pageModules = Object.values(bundle).flatMap((item) => (item.type === 'chunk' ? item.moduleIds : []));
      // Vite's and Rolldown's runtime helpers are virtual modules with no node_modules path; the fonts come from CSS.
      const viteDir = packageDir('vite');
      const rolldownDir = dirname(createRequire(`${viteDir}/package.json`).resolve('rolldown/package.json'));
      const viteLicence = readFileSync(`${viteDir}/LICENSE.md`, 'utf8');
      const fonts = ['@fontsource-variable/geist', '@fontsource-variable/geist-mono'].map((name) => packageDir(name, '../../packages/ui/package.json'));
      const mathjaxLicence = readFileSync(`${packageDir('@mathjax/src', '../../packages/render/package.json')}/LICENSE`, 'utf8');
      const notices = await thirdPartyNotices([...pageModules, ...workerModules], {
        extra: [...fonts, viteDir, rolldownDir],
        // Only Vite's own licence: the rest of its LICENSE.md is the dev server's dependencies, which the app does not include.
        only: { vite: viteLicence.split(/^# Licenses of bundled dependencies/m)[0]!.replace(/^# Vite core license\s*/, '') },
        // Packages whose npm package has no licence file (as in apps/desktop/scripts/build.mjs): the notice from their
        // package.json and sources, with the licence's text.
        fallback: {
          // isomorphic-git's: Apache-2.0 by its package.json (the plain licence text, from MathJax's copy).
          'clean-git-ref': `clean-git-ref, Copyright Eli White (https://github.com/TheSavior/clean-git-ref)\n\n${mathjaxLicence}`,
          // isomorphic-git's: MIT by its package.json (author Tyler Wanek, https://github.com/axosoft/diff3); its two files carry
          // these copyright lines.
          diff3: mitNotice(
            [
              'Copyright (c) 2006, 2008 Tony Garnock-Jones <tonyg@lshift.net>',
              'Copyright (c) 2006, 2008 LShift Ltd. <query@lshift.net>',
              'Copyright (c) 2013 Tatsuhiko Kubo <cubicdaiya@gmail.com> (onp.js, https://github.com/cubicdaiya/onp)',
            ].join('\n'),
          ),
          '@headless-tree/core': mitNotice('Copyright (c) Lukas Bach'),
          '@headless-tree/react': mitNotice('Copyright (c) Lukas Bach'),
          '@mathjax/mathjax-newcm-font': `${readFileSync(here('../desktop/build/NOTICE-mathjax-newcm-font.txt'), 'utf8')}\n${mathjaxLicence}`,
          fastdom: mitNotice('Copyright (c) 2016 Wilson Page'),
          format: mitNotice('Copyright 2010 - 2014 Sami Samhuri'),
        },
      });
      if (notices.missing.length > 0) this.error(`Bundled packages without a licence text: ${notices.missing.join(', ')}`);
      const crates = readFileSync(requireFrom('./package.json').resolve('@gitedit/tls/wasm/THIRD-PARTY-NOTICES.txt'), 'utf8');
      const header = readFileSync(here('./licenses-header.txt'), 'utf8');
      const emit = (name: string, source: string) => this.emitFile({ type: 'asset', fileName: `${LICENSES_DIR}/${name}`, source });
      emit('THIRD-PARTY-NOTICES.txt', `${header}\n${notices.text}\n${crates}`);
      emit('LICENSE.txt', readFileSync(here('../../LICENSE'), 'utf8'));
      emit('ATTRIBUTION.txt', readFileSync(here('../desktop/build/ATTRIBUTION.txt'), 'utf8'));
      // The built-in English (US) spelling dictionary (packages/spell/vendor/en-US, from dictionary-en): not a package.
      emit('dictionary-en.txt', readFileSync(here('../desktop/build/LICENSE-dictionary-en.txt'), 'utf8'));
      this.info(`third-party notices: ${notices.packages.length} packages`);
    },
  };
}
