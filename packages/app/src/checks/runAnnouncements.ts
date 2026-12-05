import { ValueStore, type Observable } from '@gitedit/platform';
import type { ChecksService, ChecksState } from '../services/types';
import { runAnnouncement } from './panel/model';

const announcers = new WeakMap<ChecksService, Observable<string>>();

/**
 * What the status bar's polite live region says about runs (FR-CHECK-04): "Checking 20 pages…" when a run starts,
 * "Checks finished: 9 problems in 4 pages." or "Checks stopped." when it ends ({@link runAnnouncement}).
 *
 * One announcer per checks service, following its state from the first call on (the first status bar) for as long as
 * the service lives. Every repository screen renders its own status bar, so the entry remounts while a run goes on;
 * the announcer outlives it, and so does what it knows: `lastRun` from before the run (which tells a finished run from
 * a cancelled one) and the last message (a remounted live region keeps its text and does not announce it again).
 */
export function runAnnouncements(checks: ChecksService): Observable<string> {
  const known = announcers.get(checks);
  if (known) return known;
  const out = new ValueStore('');
  let prev: ChecksState = checks.state.get();
  let lastRunBefore: ChecksState['lastRun'] = prev.status === 'running' ? null : prev.lastRun;
  checks.state.subscribe((next) => {
    if (prev.status !== 'running' && next.status === 'running') lastRunBefore = prev.lastRun;
    const message = runAnnouncement(prev, next, lastRunBefore);
    prev = next;
    if (message !== null) out.set(message);
  });
  announcers.set(checks, out);
  return out;
}
