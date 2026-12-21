import { isAbortError } from '@gitedit/platform';
import type { ToastContent } from '@gitedit/ui';
import { isMarkdownPath } from '@gitedit/workspace';
import type { AppServices, KeptStashView, OverlapView, PutBackOutcomeView } from '../../services/types';
import { describeError, keptStashOf, toAppErrorView } from '../../services/errors';
import { plural } from '../../services/format';
import { navigate } from '../../router';
// The app's one toast region is mounted by StructureHost; branch flows share its queue so toasts never overlap.
import { structureToasts } from '../structure/flow';

/**
 * "Put my changes back" (the guided action `restore-stash`, FR-GIT-04): the changes a branch switch or a merge set aside
 * and could not put back, kept in a stash entry that the error names (`details.stash`). The toast of a failed switch,
 * the switch, new branch and start-a-change dialogs, the branch picker, the merge start and the notices of a merge
 * offer it; {@link putBackSetAside} runs it and toasts how it went ({@link putBackToast}, {@link putBackErrorToast}).
 */

/** The guided action of an error whose set-aside changes are kept in a stash entry, or `null`. */
export function putBackAction(services: AppServices, error: unknown): { readonly label: string; readonly onAction: () => void } | null {
  const stash = keptStashOf(error);
  return stash ? { label: PUT_BACK_LABEL, onAction: () => void putBackSetAside(services, stash) } : null;
}

export const PUT_BACK_LABEL = 'Put my changes back';

/** Puts the kept changes back and toasts the outcome; whether they are back (with overlaps too). Never rejects. */
export async function putBackSetAside(services: AppServices, stash: KeptStashView): Promise<boolean> {
  try {
    structureToasts.show(putBackToast(await services.git.putBackSetAside(stash).result));
    return true;
  } catch (error) {
    if (!isAbortError(error)) structureToasts.show(putBackErrorToast(services, error, stash));
    return false;
  }
}

/**
 * The changes are back. Where they overlap what changed since they were set aside, the files hold both versions, as
 * after Sync's overlap: the toast stays and opens the page (in Source, where git's markers are plain lines) or Changes.
 */
export function putBackToast(outcome: PutBackOutcomeView): ToastContent {
  const files = outcome.overlaps;
  if (files.length === 0) return { title: 'Your changes are back', tone: 'success' };
  const one = files.length === 1 ? files[0]! : null;
  return {
    title: one ? `Your edit of ${one.title} overlaps a change made since` : 'Your edits overlap changes made since',
    description: `Your changes are back. ${overlapSentence(files)}`,
    tone: 'error',
    action: overlapAction(files),
  };
}

/**
 * The action of an overlap toast: one page opens (in Source when it holds git's markers, which Read and Edit render as
 * a heading underline), several files open Changes.
 */
export function overlapAction(files: readonly OverlapView[]): NonNullable<ToastContent['action']> {
  const one = files.length === 1 ? files[0]! : null;
  const page = one && isMarkdownPath(one.path) ? one : null;
  const markers = (page?.kind ?? 'markers') === 'markers';
  return page
    ? { label: `Open ${page.title}`, onAction: () => navigate({ screen: 'page', path: page.path, ...(markers ? { mode: 'source' as const } : {}) }) }
    : { label: 'Review changes', onAction: () => navigate({ screen: 'changes' }) };
}

/** What putting them back left in the overlapping files (`OverlapView.kind`; git's "us" is the version there now). */
function overlapSentence(files: readonly OverlapView[]): string {
  const one = files.length === 1 ? files[0]! : null;
  if (one?.kind === 'copy' && one.copy)
    return `${one.title} has the version there now, and yours is next to it as ${one.copy.title}: keep the one you want and delete the other.`;
  if (one?.kind === 'deleted-remote') return `${one.title} was deleted since, and your version is still here: keep it or delete it.`;
  if (one?.kind === 'deleted-mine') return `You had deleted ${one.title}, but it changed since, so it is still here: delete it again if you do not need it.`;
  return markersSentence(files);
}

/**
 * The overlap sentence for one page, or several files, that hold both versions between git's markers (or the user's
 * version of a file next to it, marked "(mine)"); shared with Sync's overlap toast.
 */
export function markersSentence(files: readonly OverlapView[]): string {
  if (files.length === 1) return 'The page now has both versions, between lines of <<<<<<< and >>>>>>>: keep what you want and delete the rest.';
  if (files.every((f) => (f.kind ?? 'markers') === 'markers'))
    return `${plural(files.length, 'page')} now have both versions, between lines of <<<<<<< and >>>>>>>: keep what you want and delete the rest.`;
  const copies = files.some((f) => f.kind === 'copy');
  return `${plural(files.length, 'file')} changed on both sides: pages have both versions, between lines of <<<<<<< and >>>>>>>${copies ? ', and your version of an image or other file is next to it, marked "(mine)"' : ''}. Keep what you want and delete the rest.`;
}

/**
 * Putting them back was refused, with nothing touched (the changes stay in their stash entry): a merge or rebase in
 * progress (Open merge), uncommitted edits it would overwrite or an overlap not sorted out yet (Review changes), or the
 * entry is gone. Each offers Try again once the user has dealt with it.
 */
export function putBackErrorToast(services: AppServices, error: unknown, stash: KeptStashView): ToastContent {
  const g = describeError(error);
  const again = { label: 'Try again', onAction: () => void putBackSetAside(services, stash) };
  const has = (id: string) => g.actions.some((a) => a.id === id);
  const action =
    g.code === 'OPERATION_IN_PROGRESS'
      ? { label: 'Open merge', onAction: () => navigate({ screen: 'merge' }) }
      : has('open-changes')
        ? { label: 'Review changes', onAction: () => navigate({ screen: 'changes' }) }
        : null;
  const retry = g.code !== 'NOT_FOUND' && g.code !== 'CANCELLED' ? again : null;
  return {
    title: 'Your changes could not be put back',
    // The refusal says what is in progress ("A rebase is in progress…"); the code's guide only says "the merge, rebase or cherry-pick".
    description: g.code === 'OPERATION_IN_PROGRESS' ? toAppErrorView(error).message : g.message,
    tone: 'error',
    ...(action ? { action, ...(retry ? { secondaryAction: retry } : {}) } : retry ? { action: retry } : {}),
  };
}
