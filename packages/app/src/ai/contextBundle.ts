import { GitEditError, isGitEditError } from '@gitedit/platform';
import type { AppServices, RepoPath } from '../services/types';
import type { ExportPageRef } from '../export/document';
import { showError, showInfo, structureToasts } from '../dialogs/structure/flow';

/**
 * "Copy pages as Markdown" (FR-AI-04, F14: the context bundle) from the tree's context menu: a page or folder with every
 * page below it, in tree order, as one block of text to paste into an AI tool outside the app (ChatGPT, Claude, …).
 * Each page is its Markdown source (`pages.markdown`: the open editor's text, so a change not written yet is in it too)
 * inside a `<page>` tag that names its path in the repository, so the AI can tell the pages apart and follow their
 * relative links. A short line above them says where they come from. "Copy page as Markdown" copies one page as it is.
 * The text stays exactly the file's, so a page that itself contains `</page>` is not escaped: AI tools read the tags as
 * a hint, not as a format that must parse.
 */
export interface ContextBundleRequest {
  /** The node's title: the page's, or the folder's. */
  readonly title: string;
  readonly pages: readonly ExportPageRef[];
  /** The page or folder copied: its own page leads, the rest are below it. */
  readonly kind: 'page' | 'folder';
}

export interface ContextBundle {
  readonly text: string;
  /** Pages in the bundle. */
  readonly pages: number;
  /** About how many words the pages have (the toast says so: AI tools limit how much they take in). */
  readonly words: number;
  /** Pages that could not be read: left out and named. */
  readonly skipped: readonly ExportPageRef[];
}

/** `&`, `<` and `"` escaped for an attribute of the bundle's tags. */
function attr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
}

const plural = (n: number, one: string, many = `${one}s`) => `${n === 1 ? one : many}`;

/** What the bundle holds, in words: `“Guides” and the 3 pages below it`, `the 4 pages in “guides”`. */
export function bundleScope(request: Pick<ContextBundleRequest, 'title' | 'kind'>, pages: number): string {
  if (request.kind === 'folder') return `the ${pages === 1 ? 'page' : `${pages} pages`} in “${request.title}”`;
  const below = pages - 1;
  return below === 0 ? `“${request.title}”` : `“${request.title}” and the ${below === 1 ? 'page' : `${below} pages`} below it`;
}

/** The bundle's text: one line about the pages, then each page in a `<page path="…" title="…">` tag. */
export function formatContextBundle(o: {
  readonly repository: string | null;
  readonly request: Pick<ContextBundleRequest, 'title' | 'kind'>;
  readonly pages: readonly { readonly path: RepoPath; readonly title: string; readonly text: string }[];
}): string {
  const from = o.repository ? ` from the repository ${o.repository}` : '';
  const head =
    `Markdown pages${from}: ${bundleScope(o.request, o.pages.length)}. ` +
    'Each <page> tag holds one file as it is, with its path in the repository; links between the pages are relative to those paths.';
  const body = o.pages.map((p) => {
    const text = p.text.endsWith('\n') || p.text === '' ? p.text : `${p.text}\n`;
    return `<page path="${attr(p.path)}" title="${attr(p.title)}">\n${text}</page>`;
  });
  return `${[head, ...body].join('\n\n')}\n`;
}

const words = (text: string) => text.match(/\S+/g)?.length ?? 0;

/**
 * Reads the pages and builds the bundle. A page that cannot be read is left out and named in `skipped`; when no page
 * can be read the first error is thrown. `CANCELLED` when `signal` aborts.
 */
export async function buildContextBundle(services: AppServices, request: ContextBundleRequest, signal?: AbortSignal): Promise<ContextBundle> {
  if (request.pages.length === 0) throw new GitEditError('NOT_FOUND', 'There are no pages to copy here.');
  const read: { path: RepoPath; title: string; text: string }[] = [];
  const skipped: ExportPageRef[] = [];
  let firstError: unknown = null;
  for (const ref of request.pages) {
    if (signal?.aborted) throw new GitEditError('CANCELLED', 'Copying was cancelled.');
    try {
      read.push({ path: ref.path, title: ref.title, text: await services.pages.markdown(ref.path) });
    } catch (error) {
      if (isGitEditError(error, 'CANCELLED')) throw error;
      firstError ??= error;
      skipped.push(ref);
    }
  }
  if (signal?.aborted) throw new GitEditError('CANCELLED', 'Copying was cancelled.');
  if (read.length === 0) throw firstError;
  const repository = services.repositories.current.get()?.displayName ?? null;
  return {
    text: formatContextBundle({ repository, request, pages: read }),
    pages: read.length,
    words: read.reduce((n, p) => n + words(p.text), 0),
    skipped,
  };
}

/** A toast with Cancel while copying takes a moment (many pages); none for a quick copy. */
const SLOW_MS = 400;

/** Copies the bundle and says so: how many pages, about how many words, and which pages were left out. */
export async function copyContextBundle(services: AppServices, request: ContextBundleRequest): Promise<void> {
  const controller = new AbortController();
  let toast: string | null = null;
  const timer = setTimeout(() => {
    toast = structureToasts.add({
      title: `Copying ${bundleScope(request, request.pages.length)}…`,
      action: { label: 'Cancel', onAction: () => controller.abort() },
    });
  }, SLOW_MS);
  try {
    const bundle = await buildContextBundle(services, request, controller.signal);
    if (controller.signal.aborted) return;
    await services.system.copyText(bundle.text);
    const about = `About ${bundle.words.toLocaleString('en-US')} ${plural(bundle.words, 'word')}, with their paths. Paste them into an AI tool such as ChatGPT or Claude.`;
    const title = `Copied ${bundle.pages} ${plural(bundle.pages, 'page')} as Markdown`;
    if (bundle.skipped.length) structureToasts.show({ title, description: `${about} ${leftOut(bundle.skipped)}`, tone: 'error' });
    else showInfo(title, about);
  } catch (error) {
    if (!controller.signal.aborted && !isGitEditError(error, 'CANCELLED')) showError(error);
  } finally {
    clearTimeout(timer);
    if (toast) structureToasts.close(toast);
  }
}

/** The pages left out, for the message (`Left out: Setup, Testing`). */
function leftOut(skipped: readonly ExportPageRef[]): string {
  const names = skipped.slice(0, 3).map((p) => p.title || p.path);
  const more = skipped.length > 3 ? ` and ${skipped.length - 3} more` : '';
  return `${skipped.length === 1 ? 'This page could not be read and was left out' : 'These pages could not be read and were left out'}: ${names.join(', ')}${more}.`;
}
