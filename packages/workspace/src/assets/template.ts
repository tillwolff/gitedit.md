import { GitEditError, basename, dirname, extname, toRelPath, type RelPath } from '@gitedit/platform';
import { slugify } from '@gitedit/markdown';
import type { RepoConfig } from '../config';

/**
 * Asset path templates (REQUIREMENTS §9): `{docsRoot}`, `{pageDir}`, `{pageName}`, `{pagePath}`, `{name}`,
 * `{slug}`, `{ext}`, `{date}`, `{hash:N}`.
 *
 * Definitions (repository-relative unless noted):
 * - `{docsRoot}`: the docs root (`docs`).
 * - `{pageDir}`: the folder that holds the page file (`docs/guides`; for a folder page `docs/foo/README.md` it is
 *   `docs/foo`).
 * - `{pageName}`: the page file name without extension (`deploy`); for a folder page the folder name (Q-12).
 * - `{pagePath}`: the page path relative to the docs root without extension (`guides/deploy`); for a folder page
 *   the folder path (`guides/foo`).
 * - `{name}`: the original file name without extension, made safe for every OS; for pasted images the readable
 *   default `image-YYYY-MM-DD-HHMM` (FR-ASSET-03).
 * - `{slug}`: GitHub-style slug of `{name}` (`Screenshot 2026-09-26 at 14.32` → `screenshot-2026-09-26-at-1432`).
 * - `{ext}`: lower-case extension without the dot (`png`, `drawio.svg`).
 * - `{date}`: `YYYY-MM-DD` (local time). `{hash:N}`: first N hex characters of the content's sha-256 (`{hash}` = 8).
 */

export type AssetsConfig = RepoConfig['assets'];

export interface AssetTemplateVars {
  readonly docsRoot: RelPath;
  readonly pageDir: RelPath;
  readonly pageName: string;
  readonly pagePath: string;
  readonly name: string;
  readonly slug: string;
  readonly ext: string;
  readonly date: string;
  readonly hash: string;
}

const VAR_RE = /\{(docsRoot|pageDir|pageName|pagePath|name|slug|ext|date|hash)(?::(\d{1,2}))?\}/g;
const FILE_VARS = /\{(name|slug|ext|hash)(?::\d{1,2})?\}/;

/** Expands a template; unknown `{…}` placeholders stay as written. */
export function expandAssetTemplate(template: string, vars: AssetTemplateVars): string {
  return template.replace(VAR_RE, (_all, key: keyof AssetTemplateVars, n: string | undefined) => {
    if (key === 'hash') return vars.hash.slice(0, n !== undefined ? Math.max(1, Number(n)) : 8);
    return vars[key];
  });
}

/** Whether a template names the file itself (then `customPath` is a full path template, not a folder). */
export function templateHasFileVars(template: string): boolean {
  return FILE_VARS.test(template);
}

export function templateUsesHash(template: string): boolean {
  return /\{hash(?::\d{1,2})?\}/.test(template);
}

export function localDate(now: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** Windows device names (`con`, `nul.tar`, `com1`, …), with or without further extensions. */
export const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;

/** Longest generated stem in code points: generated names stay far below the 255-character limit (NFR-10). */
export const MAX_GENERATED_STEM = 100;

/**
 * Characters that break on some OS become `-`; trailing dots and spaces are dropped; Windows device names get a
 * `-file` suffix and very long names are shortened (NFR-10).
 */
export function safeFileStem(name: string): string {
  let s = name.normalize('NFC').replace(/[<>:"/\\|?*]/g, '-');
  let out = '';
  for (const ch of s) out += ch.charCodeAt(0) < 0x20 ? '-' : ch;
  s = out.replace(/[. ]+$/, '').trim();
  const cps = Array.from(s);
  if (cps.length > MAX_GENERATED_STEM)
    s = cps
      .slice(0, MAX_GENERATED_STEM)
      .join('')
      .replace(/[. ]+$/, '')
      .trim();
  if (s === '') return 'file';
  return WINDOWS_DEVICE_NAME.test(s) ? `${s}-file` : s;
}

/** File name without its (compound) extension. */
export function stemOfName(name: string): string {
  const ext = extname(name);
  return ext ? name.slice(0, name.length - ext.length) : name;
}

/** `{pageDir}`, `{pageName}` and `{pagePath}` of a page (Q-12 for folder pages). */
export function pageVars(page: RelPath, docsRoot: RelPath, isFolderPage: boolean): Pick<AssetTemplateVars, 'docsRoot' | 'pageDir' | 'pageName' | 'pagePath'> {
  const pageDir = dirname(page);
  const fileStem = stemOfName(basename(page));
  const pageName = isFolderPage ? basename(pageDir) || fileStem : fileStem;
  const base = isFolderPage ? pageDir : pageDir === '' ? fileStem : `${pageDir}/${fileStem}`;
  let pagePath = base;
  if (docsRoot !== '' && (base === docsRoot || base.startsWith(`${docsRoot}/`))) pagePath = base.slice(docsRoot.length + 1);
  return { docsRoot, pageDir, pageName, pagePath };
}

export function slugForName(name: string): string {
  return slugify(name) || 'file';
}

/** Normalizes an expanded path; `CONFIG_INVALID` when the template leaves the repository. */
export function normalizeTemplatePath(expanded: string, template: string): RelPath {
  try {
    return toRelPath(expanded.replace(/^\/+/, ''));
  } catch (cause) {
    throw new GitEditError('CONFIG_INVALID', `The asset path template "${template}" points outside the repository.`, { cause, details: { template } });
  }
}
