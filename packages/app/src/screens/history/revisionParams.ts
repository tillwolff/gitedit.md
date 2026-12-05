import type { Route } from '../../router';
import { formatRevisionParam } from '../compare/revisions';

/**
 * Compare routes of the time-travel banner (History.md §4, FR-DIFF-01/02). The revision parameters use the Compare
 * screen's URL convention (`screens/compare/revisions.ts`: `commit:<sha>`, `parent:<sha>`, `working-tree`).
 */

/** "Compare with current": base = the viewed commit, compare = the working tree, scoped to the page. */
export function compareWithCurrentRoute(path: string, sha: string): Route {
  return { screen: 'compare', base: formatRevisionParam({ kind: 'commit', sha }), compare: formatRevisionParam({ kind: 'workingTree' }), scope: path };
}

/**
 * "Compare with previous": base = the commit's parent, compare = the commit (what it changed), scoped to the page at
 * its path in that commit (`pathAtCommit`; before a rename the commit changed the old path).
 */
export function compareWithPreviousRoute(path: string, sha: string): Route {
  return { screen: 'compare', base: formatRevisionParam({ kind: 'parentOf', sha }), compare: formatRevisionParam({ kind: 'commit', sha }), scope: path };
}
