import { useEffect, useState } from 'react';
import type { AppServices } from '../../services/types';
import { localNameProblem } from './names';

export interface BranchNameCheck {
  /** Sentence for the field error, `null` when the name is fine (or still being checked). */
  readonly problem: string | null;
  /** git's check for the current text is still running. */
  readonly checking: boolean;
}

/**
 * Validates a branch name while typing: instant local checks (empty, prefix only, exists), then git's ref rules
 * (`git.branchNameProblem`, debounced 120 ms). Results for an older text are dropped.
 */
export function useBranchNameCheck(
  services: AppServices,
  name: string,
  o: { readonly prefix?: string; readonly existing?: readonly string[] } = {},
): BranchNameCheck {
  const local = localNameProblem(name, o);
  const [remote, setRemote] = useState<{ readonly name: string; readonly problem: string | null } | null>(null);
  useEffect(() => {
    if (local) return;
    let alive = true;
    const id = setTimeout(() => {
      services.git.branchNameProblem(name.trim()).then(
        (problem) => alive && setRemote({ name, problem }),
        () => alive && setRemote({ name, problem: null }),
      );
    }, 120);
    return () => {
      alive = false;
      clearTimeout(id);
    };
  }, [services, name, local]);
  if (local) return { problem: local, checking: false };
  if (remote?.name !== name) return { problem: null, checking: true };
  return { problem: remote.problem, checking: false };
}
