// Types of webapp.mjs (the Node helper that fetches, prunes and locates the bundled draw.io webapp).
export interface DrawioPin {
  readonly version: string;
  readonly repository: string;
  readonly tag: string;
  readonly commit: string;
  readonly license: string;
  readonly budgetBytes: number;
  readonly manifest: { readonly files: number; readonly bytes: number; readonly sha256: string } | null;
}
export function drawioPin(): DrawioPin;
export function webappDir(): string;
export const overlayDir: string;
export const PRUNE: readonly RegExp[];
export function manifestOf(
  dir: string,
  o?: { exclude?: (rel: string) => boolean; strict?: boolean },
): Promise<{ files: number; bytes: number; sha256: string }>;
/** Whether the webapp in `dir` (leaving out the stamp and our overlay files) has exactly the pinned manifest. */
export function installedMatches(dir: string, manifest: { readonly files: number; readonly bytes: number; readonly sha256: string }): Promise<boolean>;
export function ensureWebapp(o?: { log?: (message: string) => void; updateManifest?: boolean }): Promise<string>;
export const FETCH_COMMAND: string;
export interface CheckoutGaps {
  readonly missing: readonly string[];
  readonly changed: readonly string[];
}
export function checkoutGaps(statusZ: string): CheckoutGaps;
export function checkoutProblem(gaps: CheckoutGaps, cache: string): string | null;
export function checkoutGapsIn(cache: string): CheckoutGaps;
/** Settings for every git call in the cache (no end-of-line conversion). */
export const RAW_GIT: readonly string[];
/** The cache's `.git/info/attributes` (no text conversion, filters, ident or working-tree encoding). */
export const RAW_ATTRIBUTES: string;
/** Checks out `commit` of `repository` into `cache`, byte for byte whatever the user's git configuration. */
export function checkoutCommit(
  pin: { readonly repository: string; readonly commit: string; readonly tag?: string },
  cache: string,
  log?: (message: string) => void,
): Promise<void>;
/** libavoid's script in the webapp (LGPL-2.1), and the bundle draw.io loads it from. */
export const LIBAVOID_FILE: string;
export const LIBAVOID_BUNDLE: string;
/** The webapp's licence files, also shipped as plain files next to the installed app. */
export const WEBAPP_LICENCE_FILES: readonly string[];
/** Puts the user's own libavoid build in place of the bundled one in a copy of the webapp (LGPL-2.1 section 6). */
export function replaceLibavoid(dir: string, script: string): Promise<void>;
