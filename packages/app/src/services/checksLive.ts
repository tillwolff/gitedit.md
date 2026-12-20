import { LIVE_RULES, type Problem } from '@gitedit/checks';

/**
 * The ChecksService's waits, read each time they start:
 * - `liveDelayMs`: the checks while typing (F31, FR-CHECK-23, D-57; Settings › Spelling "Check while typing"), shared
 *   by the real and the mock ChecksService. A page open in an editor is checked with `LIVE_RULES` when it opens and
 *   this long after its last change (a pause in typing). Only the live rules' problems of the page are replaced; a page
 *   no run checked is never out of date and "Run again" does not cover it.
 * - `flushMs`: open editors' changes are re-anchored in batches at most this often (keeps the typing path cheap, NFR-03).
 *   Shorter than `liveDelayMs`, so a pause in typing is re-anchored before it is checked.
 *
 * The app never changes them; tests shorten them instead of waiting for the app's times (#188), as with
 * `diagramWriteTiming`.
 */
export const checksTiming = { liveDelayMs: 600, flushMs: 120 };

/** `LIVE_RULES` as the set `CheckContext.rules` takes. */
export const LIVE_RULE_SET: ReadonlySet<Problem['rule']> = new Set(LIVE_RULES);

/** Whether a problem is one of the rules checked while typing (its problems are replaced by each live check). */
export const isLiveRule = (p: Pick<Problem, 'rule'>): boolean => LIVE_RULE_SET.has(p.rule);
