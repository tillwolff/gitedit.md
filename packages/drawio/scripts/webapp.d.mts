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
export function manifestOf(dir: string, o?: { exclude?: (rel: string) => boolean }): Promise<{ files: number; bytes: number; sha256: string }>;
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
