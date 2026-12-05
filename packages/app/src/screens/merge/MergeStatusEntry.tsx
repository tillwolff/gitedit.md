import { Button as AriaButton } from 'react-aria-components';
import { Icon, withHint } from '@gitedit/ui';
import { useObservable, useServices } from '../../services/context';
import { navigate, useLocation } from '../../router';
import { sessionWords } from './model';
import './merge.css';

/**
 * The way back into a merge in progress (FR-GIT-14; Merge.md §1 note "the app needs a way back into a merge that is
 * still in progress"). A status-bar item next to the branch, in the status bar's own language: git-merge icon 13,
 * `Merging main`, then `· 2 conflicts left` in the conflict red or `· ready to finish` in the resolved green. It shows
 * for merges started here and in another tool (the session observable covers both), and hides on the Merge screen
 * itself (the board's status bar says nothing about the merge there). A pull stopped at conflicts (a rebase) reads
 * `Pulling origin/main`.
 */
export function MergeStatusEntry() {
  const services = useServices();
  const session = useObservable(services.merge.session);
  const { route } = useLocation();
  if (!session || route.screen === 'merge') return null;
  const left = session.conflictsTotal - session.conflictsResolved;
  const state = left > 0 ? `${left} conflict${left === 1 ? '' : 's'} left` : 'ready to finish';
  const { noun, ing } = sessionWords(session);
  return withHint(
    <AriaButton
      className="ge-sbar__btn ge-mg-sbar"
      aria-label={`${ing} ${session.from} into ${session.into}, ${state}. Open the ${noun}`}
      data-testid="merge-status-entry"
      onPress={() => navigate({ screen: 'merge' })}
    >
      <Icon name="git-merge" size={13} strokeWidth={2} />
      <span>
        {ing} <span className="ge-mg-sbar__branch">{session.from}</span>
      </span>
      <span className={left > 0 ? 'ge-mg-danger' : 'ge-mg-success'}>· {state}</span>
    </AriaButton>,
    `Press to go back to the ${noun}`,
    'top',
  );
}
