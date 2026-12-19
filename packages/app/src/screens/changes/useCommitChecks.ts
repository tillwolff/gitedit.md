import { useEffect, useRef, useState } from 'react';
import { isGitEditError } from '@gitedit/platform';
import { useServices } from '../../services/context';
import { describeError } from '../../services/errors';
import type { CommitCheckRequest, CommitChecksView } from '../../services/types';

/** How long the summary waits after the last change of the files to commit before it checks them again. */
export const COMMIT_CHECKS_DELAY_MS = 400;

/** The summary before a commit as the form shows it (F32, D-55). */
export type CommitChecksState =
  /** Nothing to check (no page among the files to commit). */
  | { readonly status: 'idle' }
  /** A check is going on; `previous`: the last result while it is checked again (shown meanwhile, no flicker). */
  | { readonly status: 'checking'; readonly previous: CommitChecksView | null }
  | { readonly status: 'done'; readonly view: CommitChecksView }
  /** The check failed (the commit is not held up by it: the summary only warns, D-55). */
  | { readonly status: 'failed'; readonly message: string };

/**
 * How one check ended, for Commit: `done` with its view; `none` (nothing to check) and `failed` let the commit go on;
 * `cancelled` (the form went away, the files to commit or the repository changed) stops it.
 */
export type CommitCheckOutcome =
  | { readonly kind: 'done'; readonly view: CommitChecksView }
  | { readonly kind: 'none' }
  | { readonly kind: 'failed' }
  | { readonly kind: 'cancelled' };

interface Current {
  readonly key: string;
  readonly version: unknown;
  readonly controller: AbortController;
  readonly promise: Promise<CommitCheckOutcome>;
}

const NONE: CommitCheckOutcome = { kind: 'none' };
const CANCELLED: CommitCheckOutcome = { kind: 'cancelled' };

/**
 * Keeps the summary before a commit up to date (F32, D-55): checks the pages `request` names through
 * `checks.checkCommit` {@link COMMIT_CHECKS_DELAY_MS} after the request or `version` (the Changes view) last changed; a
 * newer check cancels the older one, and whoever waits for the older one gets the newer one's outcome. `checkNow()`
 * is Commit's: it always checks the files as they are now (a page can change without a new Changes view, when its line
 * counts stay the same), and answers `cancelled` when the form unmounts or the request goes away meanwhile.
 */
export function useCommitChecks(
  request: CommitCheckRequest | null,
  version: unknown,
): {
  readonly state: CommitChecksState;
  readonly checkNow: () => Promise<CommitCheckOutcome>;
} {
  const services = useServices();
  const [state, setState] = useState<CommitChecksState>({ status: 'idle' });
  const current = useRef<Current | null>(null);
  const key = request ? JSON.stringify(request) : '';

  // A function of this render: the request, key and version it starts with are this render's.
  const start = (): Promise<CommitCheckOutcome> => {
    current.current?.controller.abort();
    if (!request) {
      current.current = null;
      setState({ status: 'idle' });
      return Promise.resolve(NONE);
    }
    const controller = new AbortController();
    setState((s) => ({ status: 'checking', previous: s.status === 'done' ? s.view : s.status === 'checking' ? s.previous : null }));
    const promise = services.checks.checkCommit(request, controller.signal).then(
      (view): CommitCheckOutcome | Promise<CommitCheckOutcome> => {
        const now = current.current;
        // Replaced meanwhile (the files changed again): whoever waits for this one gets that one's outcome.
        if (now && now.controller !== controller) return now.promise;
        if (!now || controller.signal.aborted) return CANCELLED;
        setState({ status: 'done', view });
        return { kind: 'done', view };
      },
      (err: unknown): CommitCheckOutcome | Promise<CommitCheckOutcome> => {
        const now = current.current;
        if (now && now.controller !== controller) return now.promise;
        if (!now || controller.signal.aborted || isGitEditError(err, 'CANCELLED')) return CANCELLED;
        setState({ status: 'failed', message: describeError(err).message });
        return { kind: 'failed' };
      },
    );
    current.current = { key, version, controller, promise };
    return promise;
  };

  useEffect(() => {
    if (!request) {
      current.current?.controller.abort();
      current.current = null;
      setState({ status: 'idle' });
      return;
    }
    const timer = setTimeout(() => {
      // A check Commit started meanwhile for the same files is not started again.
      const c = current.current;
      if (c && c.key === key && c.version === version && !c.controller.signal.aborted) return;
      void start();
    }, COMMIT_CHECKS_DELAY_MS);
    return () => clearTimeout(timer);
    // `request` is compared by its key: a new but equal request (every render) checks nothing again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, version]);
  useEffect(
    () => () => {
      current.current?.controller.abort();
      current.current = null;
    },
    [],
  );

  return { state, checkNow: start };
}
