import { ruleMatchesKey, type Problem } from '@gitedit/checks';
import type { CommitChecksView } from './types';

/**
 * The summary before a commit (F32, Q-49, D-55), shared by the real and the mock `ChecksService.checkCommit`: what a
 * check of the pages a commit takes found, as the commit form shows it.
 */

/** No pages to check. */
export const NO_COMMIT_CHECKS: CommitChecksView = Object.freeze({ pages: 0, problems: Object.freeze([]), blocking: Object.freeze([]) });

/**
 * The view of one check: errors and warnings (info problems are hints the summary leaves out), and the problems of the
 * rules in `block` (`commit.block` of `.gitedit/checks.json`), of any severity.
 */
export function commitChecksView(pages: number, problems: readonly Problem[], block: readonly string[]): CommitChecksView {
  return Object.freeze({
    pages,
    problems: Object.freeze(problems.filter((p) => p.severity === 'error' || p.severity === 'warning')),
    blocking: Object.freeze(block.length === 0 ? [] : problems.filter((p) => block.some((key) => ruleMatchesKey(p.rule, key)))),
  });
}

/** The rules Settings → Checks "Stop commits with a possible secret" is about. */
const SAFETY_RULES = ['safety/secret', 'safety/conflict-marker'] as const;

/** Whether a `commit.block` list stops commits with a possible secret (the Settings switch is on). */
export function blocksSecrets(block: readonly string[]): boolean {
  return block.some((key) => ruleMatchesKey('safety/secret', key));
}

/**
 * `commit.block` after the Settings switch: on adds `safety` (secrets and conflict markers) unless secrets are covered
 * already; off removes the keys that cover either rule. Other keys of the list stay.
 */
export function withSafetyBlock(block: readonly string[], on: boolean): readonly string[] {
  if (on) return blocksSecrets(block) ? block : [...block, 'safety'];
  return block.filter((key) => !SAFETY_RULES.some((rule) => ruleMatchesKey(rule, key)));
}
