import { useState } from 'react';
import { Banner, Button } from '@gitedit/ui';
import { branchToasts, runGitOperation } from '../dialogs/branch/flow';
import { useObservable, useServices } from '../services/context';
import { describeError } from '../services/errors';
import type { AppServices, GitStateView } from '../services/types';

/** "Later" hides the banner until more commits are only here: per window (its services) and repository. */
const laterAt = new WeakMap<AppServices, Map<string, number>>();

/** How many commits the "only in this browser" banner names, `0` when it does not show. */
function unpushedShown(services: AppServices, git: GitStateView | null, repoId: string | null): number {
  const n = git?.unpushed ?? 0;
  if (services.app.web?.demo || !git || !repoId || n === 0 || git.hasRemote === false || git.operation) return 0;
  return n > (laterAt.get(services)?.get(repoId) ?? 0) ? n : 0;
}

/**
 * The web app's safety net (NFR-05; IMPLEMENTATION 3.7 "Storage durability"): commits that no remote has live only
 * in this browser's storage, which the browser may clear (Safari after 7 days without a visit, or under storage
 * pressure). The banner says so and offers to push them (Sync, or Publish for a branch not on the remote yet) or to
 * download a copy of the repository with its history ({@link GitService.exportCopy}). "Later" hides it until there
 * are more commits. Not in the demo, which has nowhere to push (its own banner says so).
 */
export function UnpushedBanner() {
  const services = useServices();
  const git = useObservable(services.git.state);
  const repo = useObservable(services.repositories.current);
  const [busy, setBusy] = useState<'push' | 'copy' | null>(null);
  const [, setLater] = useState(0);
  const n = unpushedShown(services, git, repo?.id ?? null);
  if (!git || !repo || n === 0) return null;
  const published = git.upstream !== null && !git.upstream.gone;
  const later = (count: number) => {
    const m = laterAt.get(services) ?? new Map<string, number>();
    m.set(repo.id, count);
    laterAt.set(services, m);
    setLater(count);
  };
  const commits = n === 1 ? '1 commit' : `${n} commits`;
  // As the status bar's Sync (or Publish): progress, the outcome and any failure with its way out come as toasts.
  const push = () => {
    setBusy('push');
    void runGitOperation(services, published ? 'sync' : 'push').finally(() => setBusy(null));
  };
  return (
    <Banner
      variant="warning"
      icon="alert-circle"
      title="Only in this browser."
      actions={
        <>
          <Button variant="ghost" size={30} hint="Press to hide this until you make more commits" onPress={() => later(n)}>
            Later
          </Button>
          {services.git.exportCopy ? (
            <Button
              variant="ghost"
              size={30}
              isDisabled={busy !== null}
              hint="Press to download the repository with its history as a zip file"
              onPress={() => {
                setBusy('copy');
                void downloadCopy(services).finally(() => setBusy(null));
              }}
            >
              {busy === 'copy' ? 'Preparing…' : 'Download a copy'}
            </Button>
          ) : null}
          <Button
            size={30}
            isDisabled={busy !== null || git.syncing}
            hint={published ? 'Press to pull and push now' : 'Press to publish this branch'}
            onPress={push}
          >
            {busy === 'push' ? (published ? 'Syncing…' : 'Publishing…') : published ? 'Sync now' : 'Publish'}
          </Button>
        </>
      }
    >
      {commits} on {git.branch ?? 'this branch'} {n === 1 ? 'is' : 'are'} not on the remote yet. The browser may clear its storage: push them, or keep a copy.
    </Banner>
  );
}

/** "Download a copy": the zip the repo worker makes, saved through the browser's download. */
async function downloadCopy(services: AppServices): Promise<void> {
  try {
    const { fileName, bytes } = await services.git.exportCopy!();
    const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'application/zip' }));
    try {
      const a = document.createElement('a');
      a.href = url;
      a.download = fileName;
      a.rel = 'noopener';
      document.body.append(a);
      a.click();
      a.remove();
    } finally {
      // The download has its own copy once it started.
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }
  } catch (err) {
    const g = describeError(err);
    branchToasts.show({ title: g.title, description: g.message, tone: 'error' });
  }
}
