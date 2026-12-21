import type { Problem, RelatedLocation } from '@gitedit/checks';
import type { CheckScope, ChecksState, ProblemView } from './types';

/**
 * Comparisons shared by the real and the mock ChecksService and the Problems panel: the services publish a new state
 * or list only when something changed, and list problems in one order.
 */
export const sameList = <T>(a: readonly T[], b: readonly T[]) => a.length === b.length && a.every((x, i) => x === b[i]);

export const sameRelated = (a: readonly RelatedLocation[] | undefined, b: readonly RelatedLocation[] | undefined) =>
  a === b || (!!a && !!b && a.length === b.length && a.every((x, i) => x.page === b[i]!.page && x.from === b[i]!.from && x.to === b[i]!.to));

export const sameState = (a: ChecksState, b: ChecksState) =>
  a.status === b.status &&
  (a.progress === b.progress || (a.progress !== null && b.progress !== null && a.progress.done === b.progress.done && a.progress.total === b.progress.total)) &&
  a.lastRun === b.lastRun &&
  a.problems === b.problems &&
  a.stale === b.stale &&
  a.rerunScope === b.rerunScope &&
  a.languagesMissing === b.languagesMissing;

export const sameScope = (a: CheckScope, b: CheckScope) => a.kind === b.kind && (a.kind !== 'page' || (b.kind === 'page' && a.path === b.path));

/** Problems in text order, then by rule and id. */
export const compareViews = (a: ProblemView, b: ProblemView) =>
  a.from - b.from || a.to - b.to || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/** Page-level problems (a missing dictionary) have no position in the text. */
export const isPageLevel = (p: Pick<Problem, 'from' | 'to' | 'quote'>): boolean => p.from === 0 && p.to === 0 && p.quote.exact === '';
