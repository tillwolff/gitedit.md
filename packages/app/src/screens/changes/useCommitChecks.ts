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

interface Current {
  readonly key: string;
  readonly version: unknown;
  readonly controller: AbortController;
  readonly promise: Promise<CommitChecksView | null>;
}

/**
 * Keeps the summary before a commit up to date (F32, D-55): checks the pages `request` names through
 * `checks.checkCommit` {@link COMMIT_CHECKS_DELAY_MS} after the request or `version` (the Changes view: a new one comes
 * with every change of the files) last changed; a newer check cancels the older one. `ensure()` gives the result for
 * the files as they are now, checking at once when the last check is older (Commit waits for it); `null` when there
 * is nothing to check or the check failed. A check replaced by a newer one answers with the newer one's result.
 */
export function useCommitChecks(
  request: CommitCheckRequest | null,
  version: unknown,
): {
  readonly state: CommitChecksState;
  readonly ensure: () => Promise<CommitChecksView | null>;
} {
  const services = useServices();
  const [state, setState] = useState<CommitChecksState>({ status: 'idle' });
  const current = useRef<Current | null>(null);
  const key = request ? JSON.stringify(request) : '';

  // A function of this render: the request, key and version it starts with are this render's.
  const start = (): Promise<CommitChecksView | null> => {
    current.current?.controller.abort();
    if (!request) {
      current.current = null;
      setState({ status: 'idle' });
      return Promise.resolve(null);
    }
    const controller = new AbortController();
    setState((s) => ({ status: 'checking', previous: s.status === 'done' ? s.view : s.status === 'checking' ? s.previous : null }));
    const promise = services.checks.checkCommit(request, controller.signal).then(
      (view) => {
        if (current.current?.controller === controller) setState({ status: 'done', view });
        return view;
      },
      (err: unknown): CommitChecksView | null | Promise<CommitChecksView | null> => {
        const now = current.current;
        // Replaced by a newer check (the files changed again): whoever waits for this one gets that one's result.
        if (now && now.controller !== controller) return now.promise;
        if (now?.controller === controller && !controller.signal.aborted && !isGitEditError(err, 'CANCELLED'))
          setState({ status: 'failed', message: describeError(err).message });
        return null;
      },
    );
    current.current = { key, version, controller, promise };
    return promise;
  };

  const ensure = (): Promise<CommitChecksView | null> => {
    const c = current.current;
    if (c && c.key === key && c.version === version && !c.controller.signal.aborted) return c.promise;
    return start();
  };
  useEffect(() => {
    if (!request) {
      current.current?.controller.abort();
      current.current = null;
      setState({ status: 'idle' });
      return;
    }
    // `ensure`: a check Commit started meanwhile for the same files is not started again.
    const timer = setTimeout(() => void ensure(), COMMIT_CHECKS_DELAY_MS);
    return () => clearTimeout(timer);
    // `request` is compared by its key: a new but equal request (every render) checks nothing again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, version]);
  useEffect(() => () => current.current?.controller.abort(), []);

  return { state, ensure };
}
